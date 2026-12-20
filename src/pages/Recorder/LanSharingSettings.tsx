import { Copy, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { LanSharingConfigPublic } from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/hooks/useToast'
import { fieldHintClass, SettingRow, SheetSection } from './recorderUi'

interface LanSharingSettingsProps {
  active: boolean
}

export function LanSharingSettings({ active }: LanSharingSettingsProps) {
  const { toast } = useToast()
  const [config, setConfig] = useState<LanSharingConfigPublic | null>(null)
  const [deviceName, setDeviceName] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!active) return
    void window.ipcRenderer.invoke(IPC_CHANNELS.tasks.lanLibrary.getSharingConfig).then(result => {
      if (result.ok && result.config) {
        setConfig(result.config)
        setDeviceName(result.config.device_name)
      } else if (result.error) {
        toast.error(result.error)
      }
    })
  }, [active, toast])

  const saveName = async () => {
    setBusy(true)
    try {
      const result = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.lanLibrary.updateSharingConfig,
        { device_name: deviceName },
      )
      if (!result.ok || !result.config) {
        toast.error(result.error || '保存本机名称失败。')
        return
      }
      setConfig(result.config)
      toast.success('本机名称已保存')
    } finally {
      setBusy(false)
    }
  }

  if (!config) {
    return <div className="py-8 text-sm text-muted-foreground">正在读取局域网共享配置...</div>
  }

  return (
    <div className="space-y-4" data-testid="lan-sharing-settings">
      <SheetSection
        title="局域网素材库共享"
        description="开启后，同一局域网内已配对的设备可以只读浏览本机素材，并复制到对方素材库。默认关闭。"
      >
        <SettingRow htmlFor="lan-sharing-enabled" label="允许局域网设备访问本机素材库">
          <Switch
            id="lan-sharing-enabled"
            checked={config.enabled}
            disabled={busy}
            onCheckedChange={async checked => {
              setBusy(true)
              try {
                const result = await window.ipcRenderer.invoke(
                  IPC_CHANNELS.tasks.lanLibrary.updateSharingConfig,
                  { enabled: checked },
                )
                if (!result.ok || !result.config) {
                  toast.error(result.error || '更新共享开关失败。')
                  return
                }
                setConfig(result.config)
              } finally {
                setBusy(false)
              }
            }}
          />
        </SettingRow>
        <SettingRow htmlFor="lan-remote-manage-enabled" label="允许已配对设备远端管理与推送">
          <Switch
            id="lan-remote-manage-enabled"
            checked={Boolean(config.allow_remote_manage)}
            disabled={busy || !config.enabled}
            onCheckedChange={async checked => {
              setBusy(true)
              try {
                const result = await window.ipcRenderer.invoke(
                  IPC_CHANNELS.tasks.lanLibrary.updateSharingConfig,
                  { allow_remote_manage: checked },
                )
                if (!result.ok || !result.config) {
                  toast.error(result.error || '更新远端管理开关失败。')
                  return
                }
                setConfig(result.config)
              } finally {
                setBusy(false)
              }
            }}
          />
        </SettingRow>
        <p className={fieldHintClass}>
          默认关闭。开启后，仍需把对应设备设为「可管理」，对方才能编辑、删除本机素材，或向本机推送文件。
        </p>
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">本机名称</div>
          <div className="flex gap-2">
            <Input value={deviceName} onChange={e => setDeviceName(e.target.value)} />
            <Button variant="outline" disabled={busy} onClick={() => void saveName()}>
              保存
            </Button>
          </div>
        </div>
        <div className="space-y-1">
          <div className="text-xs font-medium text-muted-foreground">本机局域网地址</div>
          <div className="font-mono text-xs tabular-nums">
            {(config.lan_urls.length > 0
              ? config.lan_urls
              : [`http://127.0.0.1:${config.port}`]
            ).map(url => (
              <div key={url}>{url}</div>
            ))}
          </div>
          <p className={fieldHintClass}>端口与当前录制后台服务端口一致。</p>
        </div>
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">配对码</div>
          <div className="flex items-center gap-2">
            <div className="rounded-md border bg-muted px-3 py-1.5 font-mono text-lg tracking-[0.3em]">
              {config.pairing_code}
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={async () => {
                await navigator.clipboard.writeText(config.pairing_code)
                toast.success('配对码已复制')
              }}
            >
              <Copy className="mr-1.5 h-3.5 w-3.5" />
              复制
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={async () => {
                setBusy(true)
                try {
                  const result = await window.ipcRenderer.invoke(
                    IPC_CHANNELS.tasks.lanLibrary.rotatePairingCode,
                  )
                  if (!result.ok || !result.config) {
                    toast.error(result.error || '刷新配对码失败。')
                    return
                  }
                  setConfig(result.config)
                  toast.success('配对码已刷新')
                } finally {
                  setBusy(false)
                }
              }}
            >
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              刷新配对码
            </Button>
          </div>
        </div>
      </SheetSection>

      <SheetSection
        title="已配对设备"
        description="只读设备只能浏览和复制；可管理设备在开启远端管理后才能编辑、删除和推送。移除信任后，对方需要重新输入配对码才能访问。"
      >
        {config.paired_clients.length === 0 ? (
          <div className="text-sm text-muted-foreground">暂无已配对设备</div>
        ) : (
          <ul className="space-y-2">
            {config.paired_clients.map(client => (
              <li
                key={client.client_id}
                className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{client.client_name}</div>
                  <div className="truncate text-xs text-muted-foreground">{client.client_id}</div>
                </div>
                <Select
                  value={client.permission === 'manage' ? 'manage' : 'read'}
                  onValueChange={async value => {
                    const result = await window.ipcRenderer.invoke(
                      IPC_CHANNELS.tasks.lanLibrary.setClientPermission,
                      {
                        client_id: client.client_id,
                        permission: value === 'manage' ? 'manage' : 'read',
                      },
                    )
                    if (!result.ok || !result.config) {
                      toast.error(result.error || '更新设备权限失败。')
                      return
                    }
                    setConfig(result.config)
                  }}
                >
                  <SelectTrigger
                    className="h-8 w-[104px]"
                    aria-label={`${client.client_name} 权限`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="read">只读</SelectItem>
                    <SelectItem value="manage">可管理</SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    const result = await window.ipcRenderer.invoke(
                      IPC_CHANNELS.tasks.lanLibrary.revokeClients,
                      { client_id: client.client_id },
                    )
                    if (!result.ok || !result.config) {
                      toast.error(result.error || '移除信任失败。')
                      return
                    }
                    setConfig(result.config)
                  }}
                >
                  移除信任
                </Button>
              </li>
            ))}
          </ul>
        )}
      </SheetSection>
    </div>
  )
}
