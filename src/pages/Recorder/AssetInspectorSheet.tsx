import {
  AlertTriangle,
  AudioLines,
  Clock,
  Copy,
  ExternalLink,
  FileVideo,
  FolderInput,
  FolderOpen,
  GitBranch,
  HardDrive,
  ImagePlus,
  Loader2,
  Pencil,
  Save,
  Scissors,
  SearchCheck,
  Send,
  Sparkles,
  Star,
  StickyNote,
  Trash2,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AssetDirectoryInfo, MediaAsset, SubtitleCue } from 'shared/electron-api'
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
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Textarea } from '@/components/ui/textarea'
import { type PlaybackRate, useRecorderStore } from '@/hooks/useRecorderStore'
import { useToast } from '@/hooks/useToast'
import { cn } from '@/lib/utils'
import { MoveAssetsDialog, RemuxOptionsPopover, TextPromptDialog } from './AssetDialogs'
import {
  buildWritingPreviewSrc,
  buildWritingPreviewStatusUrl,
  canRemuxAssetToMp4,
  formatAssetDateFull,
  formatBytes,
  formatDurationSec,
  formatRemuxQueueToast,
  formatTimecode,
  isHevcCodec,
  isWritingPreviewSeekKey,
  parseTimecode,
  shouldCommitWritingPreviewSeek,
  shouldResumeWritingPreviewAfterRestart,
  type WritingPreviewRestartReason,
  writingPreviewDisplayDuration,
  writingPreviewLatestOffset,
  writingPreviewSeekDisplayTime,
  writingPreviewStatusLabel,
} from './recorderModel'
import {
  ConfirmIcon,
  destructiveActionClass,
  fieldLabelClass,
  SheetSection,
  StatusDot,
  sheetContentClass,
  sheetFooterClass,
  sheetHeaderClass,
} from './recorderUi'

interface AssetInspectorSheetProps {
  asset: MediaAsset | null
  allAssets: MediaAsset[]
  directories: AssetDirectoryInfo[]
  mediaBaseUrl: string
  defaultDeleteRawAfterRemux?: boolean
  queuedRemuxIds?: string[]
  onOpenChange: (open: boolean) => void
  onSelectAsset: (asset: MediaAsset) => void
  onChanged: (nextAsset?: MediaAsset | null) => Promise<void>
  onRefresh?: () => Promise<void>
  onSendToLan?: (asset: MediaAsset) => void
}

const playbackRates: readonly PlaybackRate[] = [0.5, 1, 1.5, 2]

const stageKbdClass =
  'inline-flex h-5 min-w-5 items-center justify-center rounded border border-white/15 bg-white/5 px-1 font-mono text-xs leading-none text-zinc-400'
const inspectorBannerClass =
  'flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-xs'
const warningBannerClass = 'bg-amber-500/10 text-amber-800 dark:text-amber-200'
const inspectorChipClass =
  'rounded-md bg-muted px-2 py-1 text-xs transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
const inspectorIconButtonClass =
  'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
const inspectorFileActionClass = 'h-8 gap-1.5 px-2 text-xs font-normal'

export function AssetInspectorSheet({
  asset,
  allAssets,
  directories,
  mediaBaseUrl,
  defaultDeleteRawAfterRemux = true,
  queuedRemuxIds = [],
  onOpenChange,
  onSelectAsset,
  onChanged,
  onRefresh,
  onSendToLan,
}: AssetInspectorSheetProps) {
  const { toast } = useToast()
  const videoRef = useRef<HTMLVideoElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const hydratedIdRef = useRef<string | null>(null)

  const rate = useRecorderStore(state => state.playbackRate)
  const setRate = useRecorderStore(state => state.setPlaybackRate)
  const rateRef = useRef(rate)
  rateRef.current = rate
  const [title, setTitle] = useState('')
  const [tagsText, setTagsText] = useState('')
  const [note, setNote] = useState('')
  const [starred, setStarred] = useState(false)

  const [trimStartText, setTrimStartText] = useState('00:00:00.0')
  const [trimEndText, setTrimEndText] = useState('00:00:10.0')
  const [trimTitle, setTrimTitle] = useState('')
  const [cues, setCues] = useState<SubtitleCue[]>([])

  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [pendingDeleteCommit, setPendingDeleteCommit] = useState<{
    id: string
    leaseId: string
    trashedPaths: string[]
    failedPaths: string[]
  } | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [permanentDeleteOpen, setPermanentDeleteOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [moveOpen, setMoveOpen] = useState(false)
  const [remuxPopoverMode, setRemuxPopoverMode] = useState<'lossless' | 'h264' | null>(null)
  const [previewNonce, setPreviewNonce] = useState(0)
  const [previewStartSec, setPreviewStartSec] = useState(0)
  const [previewReady, setPreviewReady] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [previewDuration, setPreviewDuration] = useState(0)
  const [recordedDuration, setRecordedDuration] = useState(0)
  const [previewCurrentTime, setPreviewCurrentTime] = useState(0)
  const [seekDragSec, setSeekDragSec] = useState<number | null>(null)
  const lastSegmentRef = useRef(0)
  const previewNonceRef = useRef(0)
  const resumeAfterRestartRef = useRef(false)
  const ignorePauseRef = useRef(false)
  const resumedNonceRef = useRef(-1)
  const appliedPrefsNonceRef = useRef(-1)
  const mediaPrefsRef = useRef({ rate: 1, muted: false, volume: 1 })
  const pendingKeyboardSeekRef = useRef(false)
  const seekDraggingRef = useRef(false)
  const lastCommittedSeekRef = useRef<number | null>(null)
  const lastCommittedSeekAtRef = useRef(0)
  const previewReadyRef = useRef(false)
  previewReadyRef.current = previewReady
  previewNonceRef.current = previewNonce
  const onRefreshRef = useRef(onRefresh)
  onRefreshRef.current = onRefresh
  const assetRef = useRef(asset)
  assetRef.current = asset
  const mediaBaseUrlRef = useRef(mediaBaseUrl)
  mediaBaseUrlRef.current = mediaBaseUrl

  useEffect(() => {
    if (!asset) {
      hydratedIdRef.current = null
      return
    }
    if (hydratedIdRef.current === asset.id) return
    hydratedIdRef.current = asset.id
    setTitle(asset.title || asset.anchor_name || '')
    setTagsText(asset.tags.join(', '))
    setNote(asset.note || '')
    setStarred(asset.starred)
    setTrimStartText('00:00:00.0')
    setTrimEndText(formatTimecode(Math.max(1, asset.duration_sec || 10)))
    setTrimTitle('')
    setCues([])
    setPendingDeleteCommit(null)
    setRemuxPopoverMode(null)
    setPreviewNonce(0)
    setPreviewStartSec(0)
    setPreviewReady(false)
    setPreviewError('')
    setPreviewDuration(asset.duration_sec || 0)
    setRecordedDuration(asset.duration_sec || 0)
    setPreviewCurrentTime(0)
    setSeekDragSec(null)
    lastSegmentRef.current = asset.preview_segment_index ?? 0
    previewNonceRef.current = 0
    resumeAfterRestartRef.current = false
    ignorePauseRef.current = false
    resumedNonceRef.current = -1
    appliedPrefsNonceRef.current = -1
    pendingKeyboardSeekRef.current = false
    seekDraggingRef.current = false
    lastCommittedSeekRef.current = null
    lastCommittedSeekAtRef.current = 0
    mediaPrefsRef.current = { rate: rateRef.current, muted: false, volume: 1 }

    if (asset.has_subtitles) {
      void window.ipcRenderer
        .invoke(IPC_CHANNELS.tasks.recorder.getSubtitles, asset.id)
        .then(res => {
          if (res.ok) setCues(res.cues)
        })
    }
  }, [asset])

  const parentAsset = useMemo(
    () =>
      asset?.parent_asset_id
        ? (allAssets.find(item => item.id === asset.parent_asset_id) ?? null)
        : null,
    [allAssets, asset?.parent_asset_id],
  )

  const childClips = useMemo(
    () => (asset ? allAssets.filter(item => item.parent_asset_id === asset.id) : []),
    [allAssets, asset],
  )

  const trimState = useMemo(() => {
    const startSec = parseTimecode(trimStartText)
    const endSec = parseTimecode(trimEndText)
    if (startSec === null || endSec === null) {
      return { valid: false as const, message: '时间格式应为 HH:MM:SS.s' }
    }
    if (endSec <= startSec) {
      return { valid: false as const, message: '出点需晚于入点' }
    }
    return { valid: true as const, durationSec: endSec - startSec }
  }, [trimEndText, trimStartText])

  const activeMediaEl = useCallback(() => videoRef.current ?? audioRef.current, [])

  useEffect(() => {
    return () => {
      const el = videoRef.current ?? audioRef.current
      if (!el) return
      el.pause()
      el.removeAttribute('src')
      el.load()
    }
  }, [])

  useEffect(() => {
    const assetId = asset?.id
    const previewUrl = asset?.preview_url
    const writing = asset?.status === 'writing'
    return () => {
      if (!writing || !assetId) return
      const stopPath = `${(previewUrl || `/api/recorder/preview/${assetId}`).replace(/^\//, '')}/stop`
      void fetch(`${mediaBaseUrl}${stopPath}`, { method: 'POST' }).catch(() => {})
    }
  }, [asset?.id, asset?.preview_url, asset?.status, mediaBaseUrl])

  const markInPoint = useCallback(() => {
    const el = activeMediaEl()
    setTrimStartText(formatTimecode(el?.currentTime ?? 0))
  }, [activeMediaEl])

  const markOutPoint = useCallback(() => {
    const el = activeMediaEl()
    const t = el?.currentTime ?? (asset?.duration_sec || 10)
    setTrimEndText(formatTimecode(t))
  }, [activeMediaEl, asset?.duration_sec])

  const capturePreviewMediaPrefs = useCallback(() => {
    const el = videoRef.current ?? audioRef.current
    if (!el) return
    mediaPrefsRef.current = {
      rate: el.playbackRate || 1,
      muted: el.muted,
      volume: el.volume,
    }
    if (previewReadyRef.current) {
      resumeAfterRestartRef.current = !el.paused && !el.ended
    }
  }, [])

  const syncPreviewMediaPrefs = useCallback((el: HTMLMediaElement | null) => {
    if (!el) return
    mediaPrefsRef.current = {
      rate: el.playbackRate || 1,
      muted: el.muted,
      volume: el.volume,
    }
  }, [])

  const applyPreviewMediaPrefs = useCallback(
    (el: HTMLMediaElement | null) => {
      if (!el) return
      const nonce = previewNonceRef.current
      if (appliedPrefsNonceRef.current !== nonce) {
        appliedPrefsNonceRef.current = nonce
        const prefs = mediaPrefsRef.current
        el.playbackRate = prefs.rate || rate
        el.muted = prefs.muted
        el.volume = prefs.volume
      }
      if (Number.isFinite(el.duration)) {
        setPreviewDuration(previewStartSec + el.duration)
      }
    },
    [previewStartSec, rate],
  )

  const applyPreviewMediaReady = useCallback(
    (el: HTMLMediaElement | null) => {
      if (!el) return
      applyPreviewMediaPrefs(el)
      setPreviewReady(true)
      setPreviewError('')
      const nonce = previewNonceRef.current
      if (resumeAfterRestartRef.current && resumedNonceRef.current !== nonce) {
        resumedNonceRef.current = nonce
        void el.play().catch(() => {
          resumedNonceRef.current = -1
        })
      }
      ignorePauseRef.current = false
    },
    [applyPreviewMediaPrefs],
  )

  const restartWritingPreview = useCallback(
    (startSec: number, reason: WritingPreviewRestartReason = 'seek') => {
      capturePreviewMediaPrefs()
      resumeAfterRestartRef.current = shouldResumeWritingPreviewAfterRestart(
        resumeAfterRestartRef.current,
        reason,
      )
      ignorePauseRef.current = true
      setPreviewStartSec(Math.max(0, startSec))
      setPreviewReady(false)
      setPreviewError('')
      setPreviewCurrentTime(0)
      setSeekDragSec(null)
      setPreviewNonce(prev => prev + 1)
    },
    [capturePreviewMediaPrefs],
  )

  const refreshWritingPreviewStatus = useCallback(async () => {
    const current = assetRef.current
    if (current?.status !== 'writing') return 0
    try {
      const res = await fetch(buildWritingPreviewStatusUrl(mediaBaseUrlRef.current, current.id))
      if (!res.ok) return 0
      const payload = (await res.json()) as { duration_sec?: number; status?: string }
      const duration = Number(payload.duration_sec)
      if (Number.isFinite(duration) && duration > 0) {
        setRecordedDuration(prev => Math.max(prev, duration))
        return duration
      }
    } catch {
      return 0
    }
    return 0
  }, [])

  const jumpWritingPreviewToLatest = useCallback(async () => {
    const probed = await refreshWritingPreviewStatus()
    const duration = writingPreviewDisplayDuration(
      Math.max(probed, recordedDuration),
      previewDuration,
      assetRef.current?.duration_sec || 0,
    )
    restartWritingPreview(writingPreviewLatestOffset(duration), 'jump')
  }, [previewDuration, recordedDuration, refreshWritingPreviewStatus, restartWritingPreview])

  useEffect(() => {
    if (asset?.status !== 'writing') return
    void refreshWritingPreviewStatus()
    const timer = window.setInterval(() => {
      void refreshWritingPreviewStatus()
      void onRefreshRef.current?.()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [asset, refreshWritingPreviewStatus])

  useEffect(() => {
    if (!previewError || asset?.status !== 'writing') return
    const timer = window.setTimeout(() => restartWritingPreview(previewStartSec, 'retry'), 1600)
    return () => window.clearTimeout(timer)
  }, [previewError, asset?.status, previewStartSec, restartWritingPreview])

  useEffect(() => {
    if (asset?.status !== 'writing') return
    const nextIndex = asset.preview_segment_index ?? 0
    if (nextIndex === lastSegmentRef.current) return
    lastSegmentRef.current = nextIndex
    restartWritingPreview(0, 'segment')
  }, [asset, restartWritingPreview])

  useEffect(() => {
    if (!asset) return
    const canUsePlayer =
      (asset.status === 'ready' && asset.file_exists) || asset.status === 'writing'
    if (!canUsePlayer) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (renameOpen || moveOpen || deleteOpen || remuxPopoverMode !== null) return
      const target = e.target as HTMLElement | null
      if (
        target &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)
      ) {
        return
      }
      const el = activeMediaEl()
      if (!el) return
      if (e.code === 'Space') {
        e.preventDefault()
        if (el.paused) void el.play().catch(() => {})
        else el.pause()
      } else if (e.key === '[') {
        if (asset.status !== 'ready') return
        e.preventDefault()
        markInPoint()
      } else if (e.key === ']') {
        if (asset.status !== 'ready') return
        e.preventDefault()
        markOutPoint()
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        if (asset.status === 'writing') {
          restartWritingPreview(Math.max(0, previewStartSec + el.currentTime - 5), 'seek')
          return
        }
        el.currentTime = Math.max(0, el.currentTime - 5)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        if (asset.status === 'writing') {
          const limit = Math.max(
            previewDuration,
            el.duration || 0,
            previewStartSec + el.currentTime,
          )
          restartWritingPreview(Math.min(limit, previewStartSec + el.currentTime + 5), 'seek')
          return
        }
        el.currentTime = Math.min(el.duration || asset.duration_sec || 0, el.currentTime + 5)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    asset,
    renameOpen,
    moveOpen,
    deleteOpen,
    remuxPopoverMode,
    activeMediaEl,
    markInPoint,
    markOutPoint,
    previewDuration,
    previewStartSec,
    restartWritingPreview,
  ])

  const handleRateChange = (nextRate: PlaybackRate) => {
    setRate(nextRate)
    mediaPrefsRef.current = { ...mediaPrefsRef.current, rate: nextRate }
    const el = activeMediaEl()
    if (el) el.playbackRate = nextRate
  }

  const handleSeek = (seconds: number) => {
    if (asset?.status === 'writing') {
      restartWritingPreview(seconds, 'seek')
      return
    }
    const el = activeMediaEl()
    if (!el) return
    el.currentTime = Math.max(0, seconds)
    void el.play().catch(() => {})
  }

  const commitWritingPreviewSeek = (seconds: number) => {
    const next = Math.max(0, seconds)
    const now = Date.now()
    if (
      !shouldCommitWritingPreviewSeek(
        next,
        lastCommittedSeekRef.current,
        lastCommittedSeekAtRef.current,
        now,
      )
    ) {
      seekDraggingRef.current = false
      setSeekDragSec(null)
      return
    }
    lastCommittedSeekRef.current = next
    lastCommittedSeekAtRef.current = now
    seekDraggingRef.current = false
    setSeekDragSec(null)
    handleSeek(next)
  }

  const handleSetCoverFrame = async () => {
    if (!asset) return
    const el = activeMediaEl()
    const seekSec = el && Number.isFinite(el.currentTime) ? el.currentTime : 1
    setBusyAction('cover')
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.regenerateThumbnail, {
        id: asset.id,
        seek_sec: seekSec,
      })
      if (!res.ok) {
        toast.error(res.error || '更新封面失败')
        return
      }
      toast.success(`已将 ${formatTimecode(seekSec)} 画面设为封面`)
      await onChanged(res.asset)
    } finally {
      setBusyAction(null)
    }
  }

  const handleSaveMeta = async () => {
    if (!asset) return
    setBusyAction('meta')
    try {
      const tags = tagsText
        .split(/[,，]/)
        .map(t => t.trim())
        .filter(Boolean)
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.updateAsset,
        asset.id,
        {
          title: title.trim(),
          starred,
          tags,
          note,
        },
      )
      if (!res.ok) {
        toast.error(res.error || '保存素材信息失败')
        return
      }
      toast.success('素材信息已更新')
      await onChanged(res.asset)
    } finally {
      setBusyAction(null)
    }
  }

  const handleTrim = async () => {
    if (!asset) return
    const startSec = parseTimecode(trimStartText)
    const endSec = parseTimecode(trimEndText)
    if (startSec === null || endSec === null || endSec <= startSec) {
      toast.error('请填写有效的开始与结束时间点')
      return
    }
    setBusyAction('trim')
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.trimAsset, {
        id: asset.id,
        start_sec: startSec,
        end_sec: endSec,
        title: trimTitle.trim() || `${asset.anchor_name || '剪辑'}_${Math.floor(startSec)}s`,
      })
      if (!res.ok) {
        toast.error(res.error || '无损截取失败')
        return
      }
      toast.success('已无损截取新片段并加入素材库')
      await onChanged(res.asset)
    } finally {
      setBusyAction(null)
    }
  }

  const handleConfirmRemux = async ({
    ids,
    deleteRaw,
    reencodeH264,
  }: {
    ids: string[]
    deleteRaw: boolean
    reencodeH264: boolean
  }): Promise<boolean> => {
    if (!asset || ids.length === 0) return false
    setBusyAction(reencodeH264 ? 'h264' : 'remux')
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.remuxAssets, {
        ids,
        reencode_h264: reencodeH264,
        delete_raw: deleteRaw,
      })
      const feedback = formatRemuxQueueToast(res)
      if (feedback.tone === 'error') {
        toast.error(feedback.message)
        return false
      }
      toast.success(feedback.message)
      setRemuxPopoverMode(null)
      await onChanged(asset)
      return true
    } finally {
      setBusyAction(null)
    }
  }

  const handleReprobe = async () => {
    if (!asset) return
    setBusyAction('reprobe')
    try {
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.reprobeAsset,
        asset.id,
      )
      if (!res.ok) {
        toast.error(res.error || '重新检测失败')
        return
      }
      toast.success('媒体信息已更新')
      await onChanged(res.asset)
    } finally {
      setBusyAction(null)
    }
  }

  const handleDelete = async (trashFile: boolean, permanent = false) => {
    if (!asset) return
    setBusyAction('delete')
    try {
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.deleteAsset,
        asset.id,
        trashFile,
        permanent,
      )
      if (!res.ok) {
        toast.error(res.error || '删除素材失败')
        if (res.recycleUnavailable) {
          setDeleteOpen(false)
          setPermanentDeleteOpen(true)
          return
        }
        if (res.commitPending && res.leaseId) {
          setPendingDeleteCommit({
            id: asset.id,
            leaseId: res.leaseId,
            trashedPaths: res.trashedPaths ?? [],
            failedPaths: (res.failedFiles ?? []).map(item => item.path),
          })
          setDeleteOpen(false)
          setPermanentDeleteOpen(false)
          return
        }
        if (res.partial) {
          setDeleteOpen(false)
          setPermanentDeleteOpen(false)
          await onChanged(null)
        }
        return
      }
      setPendingDeleteCommit(null)
      toast.success(
        permanent ? '素材已永久删除' : trashFile ? '素材已移至系统回收站' : '已清理失效记录',
      )
      setDeleteOpen(false)
      setPermanentDeleteOpen(false)
      onOpenChange(false)
      await onChanged(null)
    } finally {
      setBusyAction(null)
    }
  }

  const handleRetryDeleteCommit = async () => {
    if (!pendingDeleteCommit) return
    setBusyAction('retry-delete-commit')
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
          onOpenChange(false)
          await onChanged(null)
        }
        return
      }
      setPendingDeleteCommit(null)
      toast.success('已补提交删除索引')
      onOpenChange(false)
      await onChanged(null)
    } finally {
      setBusyAction(null)
    }
  }

  const isAudioOnly = asset ? ['mp3', 'm4a'].includes(asset.container.toLowerCase()) : false
  const isPortrait = Boolean(asset && !isAudioOnly && asset.height > asset.width)
  const mediaSrc = asset?.media_url ? `${mediaBaseUrl}${asset.media_url.replace(/^\//, '')}` : ''
  const previewSrc =
    asset?.status === 'writing'
      ? buildWritingPreviewSrc(
          mediaBaseUrl,
          asset.preview_url || `/api/recorder/preview/${asset.id}`,
          previewStartSec,
          previewNonce,
        )
      : ''
  const posterSrc = asset?.thumb_url
    ? `${mediaBaseUrl}${asset.thumb_url.replace(/^\//, '')}`
    : undefined
  const isQueuedRemux = Boolean(
    asset && asset.status !== 'processing' && queuedRemuxIds.includes(asset.id),
  )
  const isBusyAsset = asset
    ? asset.status === 'writing' || asset.status === 'processing' || isQueuedRemux
    : false
  const isWritingPreview = asset?.status === 'writing'
  const displayDuration = isWritingPreview
    ? writingPreviewDisplayDuration(recordedDuration, previewDuration, asset?.duration_sec || 0)
    : asset?.duration_sec || 0
  const extSuffix = asset?.file_name.includes('.')
    ? `.${asset.file_name.split('.').pop()}`
    : asset
      ? `.${asset.container}`
      : '.mp4'
  const fileStem =
    asset && extSuffix && asset.file_name.endsWith(extSuffix)
      ? asset.file_name.slice(0, -extSuffix.length)
      : asset?.title || asset?.file_name || ''

  return (
    <>
      <Sheet open={asset !== null} onOpenChange={onOpenChange}>
        <SheetContent side="right" className={cn(sheetContentClass, 'sm:max-w-3xl')}>
          {asset && (
            <>
              <SheetHeader className={sheetHeaderClass}>
                <div className="flex min-w-0 items-center gap-2">
                  <SheetTitle className="truncate text-base">
                    {asset.title || asset.anchor_name || asset.file_name}
                  </SheetTitle>
                  <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                    {asset.container.toUpperCase()}
                    {asset.codec ? ` · ${asset.codec.toUpperCase()}` : ''}
                  </span>
                  {asset.starred && (
                    <Star className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-500" />
                  )}
                </div>
                <SheetDescription className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-xs tabular-nums">
                  <span>
                    {asset.platform || (asset.source === 'imported' ? '本地导入' : '直播录制')}
                  </span>
                  <span>时长 {formatDurationSec(displayDuration)}</span>
                  <span>大小 {formatBytes(asset.size_bytes)}</span>
                  {asset.width > 0 && asset.height > 0 && (
                    <span>
                      {asset.width}×{asset.height}
                    </span>
                  )}
                  {(asset.created_at > 0 || (asset.file_mtime_ns ?? 0) > 0) && (
                    <span data-testid="inspector-asset-date">{formatAssetDateFull(asset)}</span>
                  )}
                </SheetDescription>
              </SheetHeader>

              <div className="@container/inspector flex min-h-0 flex-1 flex-col">
                <div
                  data-inspector-scroll=""
                  data-layout={isPortrait ? 'side' : 'stacked'}
                  className={cn(
                    'min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-quiet',
                    isPortrait && '@[620px]/inspector:flex @[620px]/inspector:overflow-hidden',
                  )}
                >
                  <div
                    data-testid="inspector-stage"
                    className={cn(
                      'flex flex-col bg-zinc-950',
                      isPortrait &&
                        '@[620px]/inspector:w-[42%] @[620px]/inspector:max-w-[360px] @[620px]/inspector:shrink-0',
                    )}
                  >
                    {isWritingPreview && previewSrc ? (
                      <div
                        className={cn(
                          'relative flex flex-col bg-black',
                          isPortrait
                            ? 'min-h-56 @[620px]/inspector:min-h-0 @[620px]/inspector:flex-1'
                            : 'w-full',
                        )}
                        data-testid="inspector-writing-preview"
                      >
                        {isAudioOnly ? (
                          <div className="flex flex-col items-center justify-center gap-4 px-6 py-8">
                            <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white/10 text-white/70">
                              <AudioLines className="h-5 w-5" />
                            </span>
                            <audio
                              key={previewSrc}
                              ref={audioRef}
                              controls
                              src={previewSrc}
                              data-testid="inspector-preview-audio"
                              onLoadedMetadata={() => applyPreviewMediaPrefs(audioRef.current)}
                              onLoadedData={() => applyPreviewMediaReady(audioRef.current)}
                              onCanPlay={() => applyPreviewMediaReady(audioRef.current)}
                              onVolumeChange={() => syncPreviewMediaPrefs(audioRef.current)}
                              onRateChange={() => syncPreviewMediaPrefs(audioRef.current)}
                              onPlay={() => {
                                resumeAfterRestartRef.current = true
                                ignorePauseRef.current = false
                              }}
                              onPause={() => {
                                if (ignorePauseRef.current) return
                                resumeAfterRestartRef.current = false
                              }}
                              onTimeUpdate={() => {
                                const el = audioRef.current
                                if (!el) return
                                setPreviewCurrentTime(el.currentTime)
                                const total = previewStartSec + (el.duration || el.currentTime)
                                if (Number.isFinite(total)) {
                                  setPreviewDuration(prev => Math.max(prev, total))
                                }
                              }}
                              onError={() => {
                                setPreviewReady(false)
                                setPreviewError('预览流暂不可用，正在等待更多录制数据…')
                              }}
                              className="w-full"
                            >
                              <track kind="captions" />
                            </audio>
                          </div>
                        ) : (
                          <video
                            key={previewSrc}
                            ref={videoRef}
                            controls
                            playsInline
                            preload="auto"
                            src={previewSrc}
                            data-testid="inspector-preview-video"
                            onLoadedMetadata={() => applyPreviewMediaPrefs(videoRef.current)}
                            onLoadedData={() => applyPreviewMediaReady(videoRef.current)}
                            onCanPlay={() => applyPreviewMediaReady(videoRef.current)}
                            onVolumeChange={() => syncPreviewMediaPrefs(videoRef.current)}
                            onRateChange={() => syncPreviewMediaPrefs(videoRef.current)}
                            onPlay={() => {
                              resumeAfterRestartRef.current = true
                              ignorePauseRef.current = false
                            }}
                            onPause={() => {
                              if (ignorePauseRef.current) return
                              resumeAfterRestartRef.current = false
                            }}
                            onTimeUpdate={() => {
                              const el = videoRef.current
                              if (!el) return
                              setPreviewCurrentTime(el.currentTime)
                              const total =
                                previewStartSec +
                                (Number.isFinite(el.duration) ? el.duration : el.currentTime)
                              if (Number.isFinite(total)) {
                                setPreviewDuration(prev => Math.max(prev, total))
                              }
                            }}
                            onError={() => {
                              setPreviewReady(false)
                              setPreviewError('预览流暂不可用，正在等待更多录制数据…')
                            }}
                            className={cn(
                              'w-full bg-black object-contain',
                              isPortrait
                                ? 'max-h-[56vh] @[620px]/inspector:max-h-none @[620px]/inspector:min-h-0 @[620px]/inspector:flex-1'
                                : 'max-h-[46vh]',
                            )}
                            style={
                              asset.width > 0 && asset.height > 0
                                ? { aspectRatio: `${asset.width} / ${asset.height}` }
                                : undefined
                            }
                          >
                            <track kind="captions" />
                          </video>
                        )}
                        {(!previewReady || previewError) && (
                          <div className="absolute inset-0 flex items-center justify-center bg-zinc-950/80 px-6 text-center text-xs leading-relaxed text-white/80">
                            <div className="space-y-2">
                              <Loader2 className="mx-auto h-4 w-4 animate-spin" />
                              <div>{previewError || '正在缓冲录制画面…'}</div>
                            </div>
                          </div>
                        )}
                      </div>
                    ) : asset.status !== 'ready' || !mediaSrc || !asset.file_exists ? (
                      <div
                        className={cn(
                          'flex items-center justify-center px-6 text-center text-xs leading-relaxed text-white/70',
                          isPortrait
                            ? 'min-h-56 @[620px]/inspector:min-h-0 @[620px]/inspector:flex-1'
                            : 'aspect-video max-h-[46vh] w-full',
                        )}
                      >
                        {asset.status === 'processing'
                          ? `正在转封装处理（${asset.post_progress}%）`
                          : '当前文件不可播放'}
                      </div>
                    ) : isAudioOnly ? (
                      <div className="flex flex-col items-center justify-center gap-4 px-6 py-8">
                        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white/10 text-white/70">
                          <AudioLines className="h-5 w-5" />
                        </span>
                        <audio
                          ref={audioRef}
                          controls
                          src={mediaSrc}
                          onLoadedMetadata={() => {
                            if (audioRef.current) audioRef.current.playbackRate = rate
                          }}
                          className="w-full"
                        >
                          <track kind="captions" />
                        </audio>
                      </div>
                    ) : (
                      <video
                        ref={videoRef}
                        controls
                        preload="metadata"
                        poster={posterSrc}
                        src={mediaSrc}
                        onLoadedMetadata={() => {
                          if (videoRef.current) videoRef.current.playbackRate = rate
                        }}
                        className={cn(
                          'w-full bg-black object-contain',
                          isPortrait
                            ? 'max-h-[56vh] @[620px]/inspector:max-h-none @[620px]/inspector:min-h-0 @[620px]/inspector:flex-1'
                            : 'max-h-[46vh]',
                        )}
                        style={
                          asset.width > 0 && asset.height > 0
                            ? { aspectRatio: `${asset.width} / ${asset.height}` }
                            : undefined
                        }
                      >
                        <track kind="captions" />
                      </video>
                    )}

                    <div className="shrink-0 space-y-2 border-t border-white/10 px-3 py-2.5 text-xs text-zinc-300">
                      {isWritingPreview && (
                        <div
                          className="flex flex-wrap items-center justify-between gap-2"
                          data-testid="inspector-recording-status"
                        >
                          <div className="flex items-center gap-1.5 text-emerald-300">
                            <StatusDot tone="recording" pulse />
                            <span>{writingPreviewStatusLabel(asset)}</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 border border-white/15 bg-white/10 px-2.5 text-xs text-white hover:bg-white/20 hover:text-white"
                              onClick={() => restartWritingPreview(previewStartSec, 'refresh')}
                              data-testid="inspector-preview-refresh"
                            >
                              刷新预览
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 border border-white/15 bg-white/10 px-2.5 text-xs text-white hover:bg-white/20 hover:text-white"
                              onClick={() => void jumpWritingPreviewToLatest()}
                              data-testid="inspector-jump-latest"
                            >
                              跳到最新
                            </Button>
                          </div>
                        </div>
                      )}
                      {isWritingPreview && displayDuration > 0 && (
                        <label className="flex items-center gap-2 text-zinc-400">
                          <span className="shrink-0">进度</span>
                          <input
                            type="range"
                            min={0}
                            max={Math.max(displayDuration, 0.1)}
                            step={0.1}
                            value={Math.min(
                              displayDuration,
                              writingPreviewSeekDisplayTime(
                                previewStartSec,
                                previewCurrentTime,
                                seekDragSec,
                              ),
                            )}
                            onPointerDown={() => {
                              seekDraggingRef.current = true
                              capturePreviewMediaPrefs()
                            }}
                            onChange={e => {
                              const next = Number.parseFloat(e.target.value)
                              if (!Number.isFinite(next)) return
                              if (seekDraggingRef.current || pendingKeyboardSeekRef.current) {
                                setSeekDragSec(next)
                                return
                              }
                              commitWritingPreviewSeek(next)
                            }}
                            onKeyDown={e => {
                              if (isWritingPreviewSeekKey(e.key)) {
                                pendingKeyboardSeekRef.current = true
                              }
                            }}
                            onPointerUp={e => {
                              const next = Number.parseFloat(e.currentTarget.value)
                              if (Number.isFinite(next)) commitWritingPreviewSeek(next)
                            }}
                            onPointerCancel={e => {
                              const next = Number.parseFloat(e.currentTarget.value)
                              if (Number.isFinite(next)) commitWritingPreviewSeek(next)
                            }}
                            onBlur={e => {
                              if (!seekDraggingRef.current && seekDragSec === null) return
                              const next = Number.parseFloat(e.currentTarget.value)
                              if (Number.isFinite(next)) commitWritingPreviewSeek(next)
                            }}
                            onKeyUp={e => {
                              if (
                                !isWritingPreviewSeekKey(e.key) ||
                                !pendingKeyboardSeekRef.current
                              ) {
                                return
                              }
                              pendingKeyboardSeekRef.current = false
                              if (seekDragSec === null) return
                              const next = Number.parseFloat(e.currentTarget.value)
                              if (Number.isFinite(next)) commitWritingPreviewSeek(next)
                            }}
                            className="h-1.5 w-full accent-white"
                            data-testid="inspector-preview-seek"
                          />
                          <span
                            className="shrink-0 font-mono tabular-nums"
                            data-testid="inspector-preview-seek-time"
                          >
                            {formatDurationSec(
                              writingPreviewSeekDisplayTime(
                                previewStartSec,
                                previewCurrentTime,
                                seekDragSec,
                              ),
                            )}
                            {' / '}
                            {formatDurationSec(displayDuration)}
                          </span>
                        </label>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-0.5">
                          <span className="mr-1.5 text-zinc-500">倍速</span>
                          {playbackRates.map(val => (
                            <button
                              key={val}
                              type="button"
                              onClick={() => handleRateChange(val)}
                              className={cn(
                                'rounded-md px-1.5 py-0.5 font-mono transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70',
                                rate === val
                                  ? 'bg-white font-medium text-zinc-950 shadow-xs'
                                  : 'text-zinc-300 hover:bg-white/15 hover:text-white',
                              )}
                            >
                              {val}x
                            </button>
                          ))}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {!isAudioOnly && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 border border-white/15 bg-white/10 px-2.5 text-xs text-white hover:bg-white/20 hover:text-white disabled:opacity-40"
                              disabled={
                                asset.status !== 'ready' ||
                                !asset.file_exists ||
                                busyAction !== null
                              }
                              onClick={() => void handleSetCoverFrame()}
                              data-testid="set-cover-btn"
                            >
                              {busyAction === 'cover' ? (
                                <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                              ) : (
                                <ImagePlus className="mr-1 h-3 w-3" />
                              )}
                              设为封面
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 border border-white/15 bg-white/10 px-2.5 text-xs text-white hover:bg-white/20 hover:text-white disabled:opacity-40"
                            disabled={asset.status !== 'ready' || !asset.file_exists}
                            onClick={markInPoint}
                          >
                            设为入点
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 border border-white/15 bg-white/10 px-2.5 text-xs text-white hover:bg-white/20 hover:text-white disabled:opacity-40"
                            disabled={asset.status !== 'ready' || !asset.file_exists}
                            onClick={markOutPoint}
                          >
                            设为出点
                          </Button>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-zinc-500">
                        <span className="flex items-center gap-1">
                          <kbd className={stageKbdClass}>空格</kbd>
                          播放/暂停
                        </span>
                        <span className="flex items-center gap-1">
                          <kbd className={stageKbdClass}>←</kbd>
                          <kbd className={stageKbdClass}>→</kbd>
                          快退/快进 5 秒
                        </span>
                        <span className="flex items-center gap-1">
                          <kbd className={stageKbdClass}>[</kbd>
                          <kbd className={stageKbdClass}>]</kbd>
                          设入出点
                        </span>
                      </div>
                    </div>
                  </div>

                  <div
                    data-inspector-scroll=""
                    className={cn(
                      'px-5',
                      isPortrait &&
                        '@[620px]/inspector:min-h-0 @[620px]/inspector:min-w-0 @[620px]/inspector:flex-1 @[620px]/inspector:overflow-y-auto @[620px]/inspector:overscroll-contain scrollbar-quiet',
                    )}
                  >
                    {(pendingDeleteCommit ||
                      (!asset.file_exists && asset.status !== 'writing') ||
                      (asset.file_exists && asset.status === 'corrupted')) && (
                      <div className="space-y-2 pt-4">
                        {pendingDeleteCommit && (
                          <div
                            data-testid="inspector-pending-delete-commit-banner"
                            className={cn(inspectorBannerClass, warningBannerClass)}
                          >
                            <div className="flex items-center gap-2">
                              <AlertTriangle className="h-4 w-4 shrink-0" />
                              <span>
                                文件已移至回收站，但索引尚未提交，可点击重试或重启后自动对账。
                              </span>
                            </div>
                            <Button
                              variant="outline"
                              size="sm"
                              data-testid="retry-delete-commit-btn"
                              className="h-7 px-2.5 text-xs"
                              disabled={busyAction !== null}
                              onClick={() => void handleRetryDeleteCommit()}
                            >
                              {busyAction === 'retry-delete-commit'
                                ? '正在提交...'
                                : '重试提交索引'}
                            </Button>
                          </div>
                        )}

                        {!asset.file_exists && asset.status !== 'writing' && (
                          <div className={cn(inspectorBannerClass, warningBannerClass)}>
                            <div className="flex items-center gap-2">
                              <AlertTriangle className="h-4 w-4 shrink-0" />
                              <span>磁盘上找不到该视频文件，可能已被外部移动或删除。</span>
                            </div>
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 px-2.5 text-xs"
                              disabled={busyAction !== null}
                              onClick={() => void handleDelete(false)}
                            >
                              清理此记录
                            </Button>
                          </div>
                        )}

                        {asset.file_exists && asset.status === 'corrupted' && (
                          <div
                            className={cn(
                              inspectorBannerClass,
                              'bg-red-500/10 text-red-700 dark:text-red-300',
                            )}
                          >
                            <span>媒体校验未通过：{asset.post_error || '封装或编码可能损坏'}</span>
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 px-2.5 text-xs"
                              disabled={busyAction !== null}
                              onClick={() => void handleReprobe()}
                            >
                              {busyAction === 'reprobe' ? (
                                <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <SearchCheck className="mr-1 h-3.5 w-3.5" />
                              )}
                              重新检测
                            </Button>
                          </div>
                        )}
                      </div>
                    )}

                    <SheetSection
                      icon={Scissors}
                      title="无损快剪片段"
                      description="秒级生成，零重编码损耗"
                    >
                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="space-y-1">
                          <Label className={fieldLabelClass}>入点时间</Label>
                          <Input
                            value={trimStartText}
                            onChange={e => setTrimStartText(e.target.value)}
                            className="font-mono text-xs tabular-nums"
                            data-testid="trim-start-input"
                          />
                        </div>
                        <div className="space-y-1">
                          <Label className={fieldLabelClass}>出点时间</Label>
                          <Input
                            value={trimEndText}
                            onChange={e => setTrimEndText(e.target.value)}
                            className="font-mono text-xs tabular-nums"
                            data-testid="trim-end-input"
                          />
                        </div>
                        <div className="col-span-2 space-y-1">
                          <Label className={fieldLabelClass}>片段名称（可选）</Label>
                          <Input
                            value={trimTitle}
                            onChange={e => setTrimTitle(e.target.value)}
                            placeholder="如：高光时刻"
                            className="text-xs"
                            data-testid="trim-title-input"
                          />
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        {trimState.valid ? (
                          <span
                            className="font-mono text-xs tabular-nums text-muted-foreground"
                            data-testid="trim-duration-preview"
                          >
                            预计截取时长 {formatDurationSec(trimState.durationSec)} · 保留原画质
                          </span>
                        ) : (
                          <span
                            className="text-xs text-red-600 dark:text-red-400"
                            data-testid="trim-duration-preview"
                          >
                            {trimState.message}
                          </span>
                        )}
                        <Button
                          size="sm"
                          disabled={
                            isBusyAsset ||
                            !asset.file_exists ||
                            busyAction !== null ||
                            !trimState.valid
                          }
                          onClick={() => void handleTrim()}
                          data-testid="trim-submit-btn"
                        >
                          {busyAction === 'trim' ? (
                            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Scissors className="mr-1.5 h-3.5 w-3.5" />
                          )}
                          无损截取片段
                        </Button>
                      </div>
                    </SheetSection>

                    {(parentAsset || childClips.length > 0) && (
                      <SheetSection icon={GitBranch} title="素材关联链路" className="text-xs">
                        {parentAsset && (
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-muted-foreground">剪辑自原视频</span>
                            <button
                              type="button"
                              onClick={() => onSelectAsset(parentAsset)}
                              className={inspectorChipClass}
                            >
                              {parentAsset.title || parentAsset.file_name}
                            </button>
                          </div>
                        )}
                        {childClips.length > 0 && (
                          <div className="space-y-1.5">
                            <div className="text-muted-foreground">
                              衍生快剪片段（{childClips.length} 条）
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {childClips.map(child => (
                                <button
                                  key={child.id}
                                  type="button"
                                  onClick={() => onSelectAsset(child)}
                                  className={cn(inspectorChipClass, 'font-mono')}
                                >
                                  {child.title || child.file_name} ·{' '}
                                  {formatDurationSec(child.duration_sec)}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </SheetSection>
                    )}

                    {asset.has_subtitles && (
                      <SheetSection icon={Clock} title="录制时间轴" description="点击跳转对应时间">
                        {cues.length === 0 ? (
                          <div className="text-xs text-muted-foreground">暂无可用时间点记录。</div>
                        ) : (
                          <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto scrollbar-quiet">
                            {cues.map(cue => (
                              <button
                                key={cue.index}
                                type="button"
                                onClick={() => handleSeek(cue.start_sec)}
                                className={cn(inspectorChipClass, 'font-mono tabular-nums')}
                              >
                                {formatDurationSec(cue.start_sec)} · {cue.text.split(' ').at(-1)}
                              </button>
                            ))}
                          </div>
                        )}
                      </SheetSection>
                    )}

                    <SheetSection
                      icon={StickyNote}
                      title="素材备注与标签"
                      action={
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-pressed={starred}
                          className={cn(
                            'h-7 gap-1 px-2 text-xs',
                            starred
                              ? 'bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 hover:text-amber-700 dark:text-amber-300 dark:hover:text-amber-300'
                              : 'text-muted-foreground',
                          )}
                          onClick={() => setStarred(prev => !prev)}
                        >
                          <Star className={cn('h-3.5 w-3.5', starred && 'fill-current')} />
                          {starred ? '已标星' : '标星收藏'}
                        </Button>
                      }
                    >
                      <div className="space-y-1">
                        <Label className={fieldLabelClass}>标题</Label>
                        <Input value={title} onChange={e => setTitle(e.target.value)} />
                      </div>
                      <div className="space-y-1">
                        <Label className={fieldLabelClass}>标签（逗号分隔）</Label>
                        <Input
                          value={tagsText}
                          onChange={e => setTagsText(e.target.value)}
                          placeholder="如：高光, 待剪辑, 商品讲解"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label className={fieldLabelClass}>备注</Label>
                        <Textarea
                          rows={2}
                          value={note}
                          onChange={e => setNote(e.target.value)}
                          placeholder="记录直播重点或剪辑说明..."
                        />
                      </div>
                      <div className="flex justify-end">
                        <Button
                          variant="outline"
                          size="sm"
                          className="shadow-none"
                          disabled={busyAction !== null}
                          onClick={() => void handleSaveMeta()}
                        >
                          {busyAction === 'meta' ? (
                            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Save className="mr-1.5 h-3.5 w-3.5" />
                          )}
                          保存备注信息
                        </Button>
                      </div>
                    </SheetSection>

                    <SheetSection icon={HardDrive} title="磁盘位置与文件管理">
                      {asset.status === 'processing' && (
                        <div
                          data-testid="inspector-remux-processing-banner"
                          className="space-y-2 rounded-lg bg-muted/50 px-3 py-2.5 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-2 font-medium text-foreground">
                              <StatusDot tone="live" pulse />
                              正在转为 MP4
                            </span>
                            <span className="font-mono text-muted-foreground tabular-nums">
                              {asset.post_progress}%
                            </span>
                          </div>
                          <div className="h-1 w-full overflow-hidden rounded-full bg-sky-500/15">
                            <div
                              className="h-full rounded-full bg-sky-500 transition-[width] duration-300 ease-out motion-reduce:transition-none"
                              style={{
                                width: `${Math.max(4, Math.min(100, asset.post_progress))}%`,
                              }}
                            />
                          </div>
                        </div>
                      )}
                      {isQueuedRemux && (
                        <div
                          data-testid="inspector-remux-queued-banner"
                          className={cn(inspectorBannerClass, 'bg-muted/50 text-muted-foreground')}
                        >
                          <div className="flex items-center gap-2">
                            <StatusDot tone="idle" />
                            <span>已加入 MP4 转换队列，正在等待依次处理…</span>
                          </div>
                        </div>
                      )}
                      {asset.post_error && (
                        <div
                          data-testid="inspector-post-error-banner"
                          className={cn(
                            inspectorBannerClass,
                            'bg-red-500/10 text-red-700 dark:text-red-300',
                          )}
                        >
                          <div className="flex items-start gap-2">
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                            <span className="break-all">上次转封装失败：{asset.post_error}</span>
                          </div>
                        </div>
                      )}
                      <div className="flex items-start gap-1 rounded-md bg-muted/60 py-1 pr-1 pl-2.5">
                        <span className="min-w-0 flex-1 py-1 font-mono text-xs leading-5 break-all text-muted-foreground">
                          {asset.file_path}
                        </span>
                        <button
                          type="button"
                          aria-label="复制路径"
                          title="复制路径"
                          className={inspectorIconButtonClass}
                          onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(asset.file_path)
                              toast.success('已复制文件路径')
                            } catch {
                              toast.error('复制文件路径失败，请检查剪贴板权限')
                            }
                          }}
                        >
                          <Copy className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <div className="-mx-2 flex flex-wrap gap-x-0.5 gap-y-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          className={inspectorFileActionClass}
                          disabled={isBusyAsset || !asset.file_exists || busyAction !== null}
                          onClick={() => setRenameOpen(true)}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          重命名文件
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className={inspectorFileActionClass}
                          disabled={isBusyAsset || !asset.file_exists || busyAction !== null}
                          onClick={() => setMoveOpen(true)}
                        >
                          <FolderInput className="h-3.5 w-3.5" />
                          移动到目录
                        </Button>
                        {canRemuxAssetToMp4(asset, false, isQueuedRemux) && (
                          <RemuxOptionsPopover
                            open={remuxPopoverMode === 'lossless'}
                            onOpenChange={open => setRemuxPopoverMode(open ? 'lossless' : null)}
                            assets={[asset]}
                            defaultDeleteRaw={defaultDeleteRawAfterRemux}
                            defaultReencodeH264={false}
                            busy={busyAction === 'remux' || busyAction === 'h264'}
                            side="top"
                            align="start"
                            onConfirm={handleConfirmRemux}
                          >
                            <Button
                              variant="ghost"
                              size="sm"
                              className={inspectorFileActionClass}
                              disabled={isBusyAsset || !asset.file_exists || busyAction !== null}
                            >
                              <FileVideo className="h-3.5 w-3.5" />
                              无损转 MP4
                            </Button>
                          </RemuxOptionsPopover>
                        )}
                        {isHevcCodec(asset.codec) && (
                          <RemuxOptionsPopover
                            open={remuxPopoverMode === 'h264'}
                            onOpenChange={open => setRemuxPopoverMode(open ? 'h264' : null)}
                            assets={[asset]}
                            defaultDeleteRaw={defaultDeleteRawAfterRemux}
                            defaultReencodeH264={true}
                            busy={busyAction === 'remux' || busyAction === 'h264'}
                            side="top"
                            align="start"
                            onConfirm={handleConfirmRemux}
                          >
                            <Button
                              variant="ghost"
                              size="sm"
                              className={inspectorFileActionClass}
                              disabled={isBusyAsset || !asset.file_exists || busyAction !== null}
                            >
                              <Sparkles className="h-3.5 w-3.5" />
                              转码 H.264 兼容
                            </Button>
                          </RemuxOptionsPopover>
                        )}
                      </div>
                    </SheetSection>
                  </div>
                </div>

                <div className={cn(sheetFooterClass, 'justify-between')}>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-red-600 hover:bg-red-500/10 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"
                    disabled={isBusyAsset || busyAction !== null}
                    onClick={() => setDeleteOpen(true)}
                  >
                    <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                    移至回收站
                  </Button>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="shadow-none"
                      disabled={isBusyAsset || !asset.file_exists}
                      onClick={() => onSendToLan?.(asset)}
                    >
                      <Send className="mr-1.5 h-3.5 w-3.5" />
                      发送到局域网设备
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="shadow-none"
                      disabled={!asset.file_exists}
                      onClick={() =>
                        void window.ipcRenderer.invoke(
                          IPC_CHANNELS.tasks.recorder.revealAsset,
                          asset.id,
                        )
                      }
                    >
                      <FolderOpen className="mr-1.5 h-3.5 w-3.5" />
                      定位文件
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="shadow-none"
                      disabled={!asset.file_exists}
                      onClick={() =>
                        void window.ipcRenderer.invoke(
                          IPC_CHANNELS.tasks.recorder.openAsset,
                          asset.id,
                        )
                      }
                    >
                      <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                      系统播放器打开
                    </Button>
                  </div>
                </div>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>

      <TextPromptDialog
        open={renameOpen && asset !== null}
        title="重命名录像文件"
        description="同时重命名磁盘文件、素材标题及同名时间轴字幕文件"
        label="新文件名称"
        defaultValue={fileStem}
        suffixBadge={extSuffix}
        confirmText="保存"
        busy={busyAction === 'rename'}
        onOpenChange={setRenameOpen}
        onSubmit={async newName => {
          if (!asset) return
          setBusyAction('rename')
          try {
            const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.renameAsset, {
              id: asset.id,
              new_name: newName,
              sync_title: true,
            })
            if (!res.ok) {
              toast.error(res.error || '重命名文件失败')
              return
            }
            if (res.asset) setTitle(res.asset.title)
            toast.success('文件重命名成功')
            setRenameOpen(false)
            await onChanged(res.asset)
          } finally {
            setBusyAction(null)
          }
        }}
      />

      <MoveAssetsDialog
        open={moveOpen && asset !== null}
        assetCount={1}
        directories={directories}
        currentFolderPath={asset?.folder_path}
        onOpenChange={setMoveOpen}
        onCreateSubfolder={async (parentPath, name) => {
          const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.createSubfolder, {
            parent_path: parentPath,
            name,
          })
          if (!res.ok) {
            toast.error(res.error || '新建子文件夹失败')
            return null
          }
          await onChanged(asset)
          return res.folder_path ?? null
        }}
        onConfirm={async targetDir => {
          if (!asset) return
          const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.moveAssets, {
            ids: [asset.id],
            target_dir: targetDir,
          })
          if (!res.ok) {
            toast.error(res.error || '移动素材失败')
            return
          }
          toast.success('已移动到目标文件夹')
          setMoveOpen(false)
          await onChanged(res.moved?.[0] ?? asset)
        }}
      />

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <ConfirmIcon icon={Trash2} tone="danger" />
            <AlertDialogTitle>确认将素材移至回收站？</AlertDialogTitle>
            <AlertDialogDescription>
              将移除素材库记录并将磁盘文件「{asset?.title || asset?.anchor_name || asset?.file_name}
              」移入系统回收站。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className={destructiveActionClass}
              onClick={() => void handleDelete(true)}
            >
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={permanentDeleteOpen} onOpenChange={setPermanentDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <ConfirmIcon icon={AlertTriangle} tone="danger" />
            <AlertDialogTitle>改为永久删除？</AlertDialogTitle>
            <AlertDialogDescription>
              Windows 回收站无法接收「
              {asset?.title || asset?.anchor_name || asset?.file_name}
              」。永久删除后无法从回收站恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>保留文件</AlertDialogCancel>
            <AlertDialogAction
              className={destructiveActionClass}
              onClick={() => void handleDelete(true, true)}
            >
              确认永久删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
