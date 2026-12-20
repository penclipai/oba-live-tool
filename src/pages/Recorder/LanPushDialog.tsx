import { useEffect, useMemo, useState } from 'react'
import type { LanPeerPublic, LanRemoteDirectory } from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'

interface PeerCapability {
  peer: LanPeerPublic
  canManage: boolean
  directories: LanRemoteDirectory[]
  error?: string
}

function directoryAccessible(dir: LanRemoteDirectory) {
  return dir.accessible !== false
}

function pickDirectoryId(directories: LanRemoteDirectory[]) {
  const accessible = directories.filter(directoryAccessible)
  return (
    accessible.find(dir => dir.is_recording_target)?.id ||
    accessible[0]?.id ||
    directories.find(dir => dir.is_recording_target)?.id ||
    directories[0]?.id ||
    ''
  )
}

interface LanPushDialogProps {
  open: boolean
  assetIds: string[]
  peers: LanPeerPublic[]
  onOpenChange: (open: boolean) => void
  onConfirm: (peerId: string, targetDirectoryId: string) => Promise<void>
}

export function LanPushDialog({
  open,
  assetIds,
  peers,
  onOpenChange,
  onConfirm,
}: LanPushDialogProps) {
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [capabilities, setCapabilities] = useState<PeerCapability[]>([])
  const [peerId, setPeerId] = useState('')
  const [directoryId, setDirectoryId] = useState('')

  const pairedOnline = useMemo(() => peers.filter(peer => peer.paired && peer.online), [peers])
  const selected = capabilities.find(item => item.peer.id === peerId)
  const selectedDirectory = selected?.directories.find(dir => dir.id === directoryId)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    void Promise.all(
      pairedOnline.map(async peer => {
        try {
          const result = await window.ipcRenderer.invoke(
            IPC_CHANNELS.tasks.lanLibrary.getPeerAssets,
            peer.id,
          )
          return {
            peer,
            canManage: Boolean(result.ok && result.can_manage),
            directories: result.directories ?? [],
            error: result.ok ? undefined : result.error,
          } satisfies PeerCapability
        } catch (error) {
          return {
            peer,
            canManage: false,
            directories: [],
            error: error instanceof Error ? error.message : '无法读取对方权限。',
          } satisfies PeerCapability
        }
      }),
    ).then(next => {
      if (cancelled) return
      setCapabilities(next)
      const firstManage = next.find(item => item.canManage)
      const initial = firstManage ?? next[0]
      setPeerId(initial?.peer.id ?? '')
      setDirectoryId(pickDirectoryId(initial?.directories ?? []))
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [open, pairedOnline])

  useEffect(() => {
    if (!selected) return
    setDirectoryId(pickDirectoryId(selected.directories))
  }, [selected])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>发送到局域网设备</DialogTitle>
          <DialogDescription>
            将所选本机素材推送到已配对设备。对方需开启远端管理，并将本机设为可管理。
          </DialogDescription>
        </DialogHeader>
        {pairedOnline.length === 0 ? (
          <div className="text-sm text-muted-foreground">暂无在线且已配对的局域网设备。</div>
        ) : loading ? (
          <div className="text-sm text-muted-foreground">正在读取对方权限与目录...</div>
        ) : (
          <div className="space-y-3">
            <div className="space-y-2">
              <Label>目标设备</Label>
              <div className="space-y-1.5">
                {capabilities.map(item => (
                  <button
                    key={item.peer.id}
                    type="button"
                    onClick={() => setPeerId(item.peer.id)}
                    className={cn(
                      'flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left text-sm',
                      peerId === item.peer.id
                        ? 'border-primary bg-primary/5'
                        : 'hover:bg-accent/60',
                    )}
                  >
                    <span className="truncate font-medium">{item.peer.deviceName}</span>
                    {item.canManage ? (
                      <Badge variant="secondary">可管理</Badge>
                    ) : (
                      <Badge variant="outline">未开启远端管理</Badge>
                    )}
                  </button>
                ))}
              </div>
              {selected && !selected.canManage && (
                <p className="text-xs text-amber-700 dark:text-amber-300">
                  该设备尚未授权本机推送。请让对方开启「允许已配对设备远端管理与推送」，并把本机设为可管理。
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label>目标目录</Label>
              <Select
                value={directoryId}
                onValueChange={setDirectoryId}
                disabled={!selected?.canManage || selected.directories.length === 0}
              >
                <SelectTrigger>
                  <SelectValue placeholder="选择对方素材目录" />
                </SelectTrigger>
                <SelectContent>
                  {(selected?.directories ?? []).map(dir => (
                    <SelectItem key={dir.id} value={dir.id} disabled={!directoryAccessible(dir)}>
                      {dir.name}
                      {dir.is_recording_target ? '（录制目录）' : ''}
                      {!directoryAccessible(dir) ? '（不可用）' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {(selected?.directories ?? []).some(dir => !directoryAccessible(dir)) && (
                <p className="text-xs text-muted-foreground">
                  部分对方目录当前不可用，已优先选择可写入目录。
                </p>
              )}
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            disabled={
              submitting ||
              assetIds.length === 0 ||
              !selected?.canManage ||
              !directoryId ||
              (selectedDirectory ? !directoryAccessible(selectedDirectory) : false)
            }
            onClick={async () => {
              if (!selected) return
              setSubmitting(true)
              try {
                await onConfirm(selected.peer.id, directoryId)
                onOpenChange(false)
              } finally {
                setSubmitting(false)
              }
            }}
          >
            开始推送
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
