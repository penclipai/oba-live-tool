import { ChevronDown, ChevronUp, Download, Loader2, RotateCcw, Upload, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { LanTransferJob } from 'shared/electron-api'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { cn } from '@/lib/utils'
import { formatBytes } from './recorderModel'
import { StatusDot } from './recorderUi'

interface LanTransferQueueProps {
  jobs: LanTransferJob[]
  onCancel: (jobId: string) => void
  onRetry: (jobId: string) => void
  onClearFinished: () => void
}

function statusLabel(job: LanTransferJob) {
  if (job.status === 'queued') return '排队中'
  if (job.status === 'running') return job.direction === 'push' ? '推送中' : '拉取中'
  if (job.status === 'completed') return '已完成'
  if (job.status === 'cancelled') return '已取消'
  return '失败'
}

function statusTone(job: LanTransferJob): 'recording' | 'live' | 'warning' | 'error' | 'idle' {
  if (job.status === 'running') return job.direction === 'push' ? 'warning' : 'live'
  if (job.status === 'completed') return 'recording'
  if (job.status === 'failed') return 'error'
  return 'idle'
}

function transferredBytes(job: LanTransferJob) {
  return job.bytesTransferred || job.bytesDownloaded || 0
}

export function LanTransferQueue({
  jobs,
  onCancel,
  onRetry,
  onClearFinished,
}: LanTransferQueueProps) {
  const [collapsed, setCollapsed] = useState(false)
  const activeCount = jobs.filter(job => job.status === 'queued' || job.status === 'running').length
  const finishedCount = jobs.filter(
    job => job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled',
  ).length
  const visibleJobs = useMemo(() => jobs.slice().reverse(), [jobs])

  if (jobs.length === 0) return null

  return (
    <div
      className="fixed right-4 bottom-4 z-40 w-[min(100%-2rem,360px)] rounded-xl border bg-card shadow-lg"
      data-testid="lan-transfer-queue"
    >
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">局域网传输队列</div>
          <div className="text-xs text-muted-foreground">
            {activeCount > 0 ? `${activeCount} 个进行中` : '暂无进行中任务'}
            {finishedCount > 0 ? ` · ${finishedCount} 个已结束` : ''}
          </div>
        </div>
        {finishedCount > 0 && (
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={onClearFinished}>
            清除已完成
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          aria-label={collapsed ? '展开传输队列' : '折叠传输队列'}
          onClick={() => setCollapsed(value => !value)}
        >
          {collapsed ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
        </Button>
      </div>
      {!collapsed && (
        <ul className="max-h-72 space-y-1 overflow-y-auto overscroll-contain p-2 scrollbar-quiet">
          {visibleJobs.map(job => {
            const transferred = transferredBytes(job)
            const percent =
              job.totalBytes > 0
                ? Math.min(100, Math.round((transferred / job.totalBytes) * 100))
                : job.status === 'completed'
                  ? 100
                  : 0
            const pushing = job.direction === 'push'
            return (
              <li key={job.jobId} className="rounded-lg px-2 py-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                        {pushing ? (
                          <Upload className="h-3 w-3" />
                        ) : (
                          <Download className="h-3 w-3" />
                        )}
                        {pushing ? '推送' : '拉取'}
                      </span>
                      <div className="truncate text-sm font-medium">{job.title}</div>
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                      <StatusDot tone={statusTone(job)} pulse={job.status === 'running'} />
                      <span className="truncate">
                        {job.peerName} · {statusLabel(job)}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {(job.status === 'queued' || job.status === 'running') && (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`取消 ${job.title}`}
                        onClick={() => onCancel(job.jobId)}
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    {(job.status === 'failed' || job.status === 'cancelled') && (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`重试 ${job.title}`}
                        onClick={() => onRetry(job.jobId)}
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    {job.status === 'running' && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                    )}
                  </div>
                </div>
                <Progress value={percent} className="mt-2 h-1 transition-all duration-200" />
                <div className="mt-1 flex items-center justify-between font-mono text-xs tabular-nums text-muted-foreground">
                  <span>
                    {formatBytes(transferred)}
                    {job.totalBytes > 0 ? ` / ${formatBytes(job.totalBytes)}` : ''}
                  </span>
                  <span className={cn(job.status === 'failed' && 'font-sans text-destructive')}>
                    {job.status === 'running'
                      ? `${(job.speedBps / (1024 * 1024)).toFixed(2)} MB/s`
                      : job.error || `${percent}%`}
                  </span>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
