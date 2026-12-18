import {
  AlertTriangle,
  BellRing,
  Check,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Eye,
  EyeOff,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldAlert,
  Trash2,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type {
  PushHistoryEntry,
  PushPlusChannel,
  PushPlusConfig,
  PushPlusSummary,
  PushPlusTemplate,
  PushPlusUpdateConfigInput,
} from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { useToast } from '@/hooks/useToast'
import { cn } from '@/lib/utils'

interface NotifySettingsTabProps {
  active: boolean
  onSaved: () => Promise<void>
}

const DEFAULT_TITLE_TEMPLATE = '【开播通知】{anchor} 开播了'
const DEFAULT_CONTENT_TEMPLATE =
  '<p><strong>主播：</strong>{anchor}</p><p><strong>平台：</strong>{platform}</p><p><strong>标题：</strong>{title}</p><p><strong>时间：</strong>{time}</p><p><strong>链接：</strong><a href="{url}">{url}</a></p>'

const CHANNEL_OPTIONS: Array<{ value: PushPlusChannel; label: string; shortLabel: string }> = [
  { value: 'wechat', label: '微信公众号', shortLabel: '微信' },
  { value: 'cp', label: '企业微信', shortLabel: '企业微信' },
  { value: 'webhook', label: 'Webhook', shortLabel: 'Webhook' },
  { value: 'sms', label: '短信', shortLabel: '短信' },
  { value: 'app', label: 'PushPlus App', shortLabel: 'App' },
]

function normalizeChannels(cfg: PushPlusConfig): PushPlusChannel[] {
  if (Array.isArray(cfg.channels) && cfg.channels.length > 0) {
    return cfg.channels
  }
  return ['wechat']
}

function summarizeChannels(channels: PushPlusChannel[]): string {
  const labels = channels.map(ch => CHANNEL_OPTIONS.find(opt => opt.value === ch)?.shortLabel ?? ch)
  return labels.join(' + ')
}

const TEMPLATE_OPTIONS: Array<{ value: PushPlusTemplate; label: string }> = [
  { value: 'html', label: 'HTML 卡片' },
  { value: 'markdown', label: 'Markdown' },
  { value: 'txt', label: '纯文本' },
  { value: 'json', label: 'JSON' },
]

const QUIET_HOUR_OPTIONS = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0'))
const QUIET_MINUTE_OPTIONS = Array.from({ length: 60 }, (_, minute) =>
  String(minute).padStart(2, '0'),
)

function splitQuietTime(value: string): { hour: string; minute: string } {
  const [hour = '00', minute = '00'] = value.split(':')
  return {
    hour: QUIET_HOUR_OPTIONS.includes(hour) ? hour : '00',
    minute: QUIET_MINUTE_OPTIONS.includes(minute) ? minute : '00',
  }
}

interface QuietTimeSelectProps {
  value: string
  disabled: boolean
  hourLabel: string
  minuteLabel: string
  hourTestId: string
  minuteTestId: string
  onChange: (value: string) => void
}

function QuietTimeSelect({
  value,
  disabled,
  hourLabel,
  minuteLabel,
  hourTestId,
  minuteTestId,
  onChange,
}: QuietTimeSelectProps) {
  const { hour, minute } = splitQuietTime(value)
  return (
    <div className="flex min-w-[152px] flex-1 items-center gap-1.5">
      <Select
        disabled={disabled}
        value={hour}
        onValueChange={nextHour => onChange(`${nextHour}:${minute}`)}
      >
        <SelectTrigger
          aria-label={hourLabel}
          className="h-8 min-w-0 flex-1 font-mono text-xs tabular-nums"
          data-testid={hourTestId}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {QUIET_HOUR_OPTIONS.map(option => (
            <SelectItem key={option} value={option} className="font-mono text-xs tabular-nums">
              {option} 时
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        disabled={disabled}
        value={minute}
        onValueChange={nextMinute => onChange(`${hour}:${nextMinute}`)}
      >
        <SelectTrigger
          aria-label={minuteLabel}
          className="h-8 w-[72px] font-mono text-xs tabular-nums"
          data-testid={minuteTestId}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {QUIET_MINUTE_OPTIONS.map(option => (
            <SelectItem key={option} value={option} className="font-mono text-xs tabular-nums">
              {option} 分
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

function formatTimestamp(ts: number): string {
  if (!ts) return '-'
  const d = new Date(ts * 1000)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

export function NotifySettingsTab({ active, onSaved }: NotifySettingsTabProps) {
  const { toast } = useToast()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const [showToken, setShowToken] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [tokenInput, setTokenInput] = useState('')
  const [channelOptionInputs, setChannelOptionInputs] = useState<
    Partial<Record<PushPlusChannel, string>>
  >({})
  const [config, setConfig] = useState<PushPlusConfig | null>(null)
  const [summary, setSummary] = useState<PushPlusSummary | null>(null)
  const [history, setHistory] = useState<PushHistoryEntry[]>([])
  const [lastTestEntry, setLastTestEntry] = useState<PushHistoryEntry | null>(null)

  const loadAll = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const [cfgRes, histRes] = await Promise.all([
        window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.getNotifyConfig),
        window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.getNotifyHistory),
      ])
      if (!cfgRes.ok || !cfgRes.config) {
        setLoadError(cfgRes.error || '读取 PushPlus 推送配置失败，请重试')
      } else {
        setConfig(cfgRes.config)
        setChannelOptionInputs({})
      }
      if (cfgRes.summary) {
        setSummary(cfgRes.summary)
      } else if (histRes.summary) {
        setSummary(histRes.summary)
      }
      if (histRes.ok) {
        setHistory(histRes.history)
      }
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : '读取 PushPlus 推送配置失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    setTokenInput('')
    setShowToken(false)
    void loadAll()
  }, [active, loadAll])

  const selectedChannels = config ? normalizeChannels(config) : (['wechat'] as PushPlusChannel[])

  const toggleChannel = (channel: PushPlusChannel) => {
    if (!config) return
    const exists = selectedChannels.includes(channel)
    if (exists && selectedChannels.length === 1) {
      toast.error('至少需保留一个推送渠道')
      return
    }
    const next = exists
      ? selectedChannels.filter(item => item !== channel)
      : [...selectedChannels, channel]
    setConfig({
      ...config,
      channels: next,
      channel: next.join(','),
    })
  }

  const updateChannelOption = (channel: PushPlusChannel, value: string) => {
    const clean = value.replaceAll(',', '')
    setChannelOptionInputs(prev => ({ ...prev, [channel]: clean }))
  }

  const collectDraftChannelOptions = (): Partial<Record<PushPlusChannel, string>> => {
    const opts: Partial<Record<PushPlusChannel, string>> = {}
    for (const ch of ['webhook', 'cp'] as const) {
      const val = (channelOptionInputs[ch] ?? '').replaceAll(',', '').trim()
      if (val) {
        opts[ch] = val
      }
    }
    return opts
  }

  const buildPatch = (): PushPlusUpdateConfigInput => {
    if (!config) return {}
    const channels = normalizeChannels(config)
    const draftOpts = collectDraftChannelOptions()
    const patch: PushPlusUpdateConfigInput = {
      enabled: config.enabled,
      channels,
      channel: channels.join(','),
      template: config.template,
      topic: config.topic.trim(),
      cooldown_sec: config.cooldown_sec,
      quiet_hours_enabled: config.quiet_hours_enabled,
      quiet_start: config.quiet_start,
      quiet_end: config.quiet_end,
      notify_on_live_start: true,
      notify_on_live_end: config.notify_on_live_end,
      notify_on_disk_low: config.notify_on_disk_low,
      notify_on_recording_error: config.notify_on_recording_error,
      title_template: config.title_template,
      content_template: config.content_template,
    }
    if (Object.keys(draftOpts).length > 0) {
      patch.channel_options = draftOpts
    }
    if (tokenInput.trim()) {
      patch.token = tokenInput.trim()
    }
    return patch
  }

  const handleSave = async () => {
    if (!config) return
    setSaving(true)
    try {
      const res = await window.ipcRenderer.invoke(
        IPC_CHANNELS.tasks.recorder.updateNotifyConfig,
        buildPatch(),
      )
      if (!res.ok) {
        toast.error(res.error || '保存 PushPlus 配置失败')
        return
      }
      if (res.config) setConfig(res.config)
      if (res.summary) setSummary(res.summary)
      setTokenInput('')
      setChannelOptionInputs({})
      toast.success('PushPlus 开播推送配置已保存')
      await onSaved()
    } finally {
      setSaving(false)
    }
  }

  const handleClearChannelOption = async (channel: PushPlusChannel) => {
    setSaving(true)
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.updateNotifyConfig, {
        clear_channel_options: [channel],
      })
      if (!res.ok) {
        toast.error(res.error || '清除渠道凭据失败')
        return
      }
      if (res.config) setConfig(res.config)
      if (res.summary) setSummary(res.summary)
      setChannelOptionInputs(prev => {
        const next = { ...prev }
        delete next[channel]
        return next
      })
      toast.success(channel === 'webhook' ? '已清除保存的 Webhook 编码' : '已清除企业微信应用编码')
      await onSaved()
    } finally {
      setSaving(false)
    }
  }

  const handleClearToken = async () => {
    setSaving(true)
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.updateNotifyConfig, {
        clear_token: true,
      })
      if (!res.ok) {
        toast.error(res.error || '清除 Token 失败')
        return
      }
      if (res.config) setConfig(res.config)
      if (res.summary) setSummary(res.summary)
      setTokenInput('')
      toast.success('已清除保存的 PushPlus Token')
      await onSaved()
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    if (!config) return
    setTesting(true)
    try {
      const channels = normalizeChannels(config)
      const draftOpts = collectDraftChannelOptions()
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.testNotify, {
        ...(tokenInput.trim() ? { token: tokenInput.trim() } : {}),
        channels,
        channel: channels.join(','),
        ...(Object.keys(draftOpts).length > 0 ? { channel_options: draftOpts } : {}),
        template: config.template,
        topic: config.topic.trim(),
        title_template: config.title_template,
        content_template: config.content_template,
      })
      if (res.entry) setLastTestEntry(res.entry)
      if (res.history) setHistory(res.history)
      if (res.summary) setSummary(res.summary)
      if (!res.ok && !res.entry) {
        toast.error(res.error || '测试推送失败')
      }
      await onSaved()
    } finally {
      setTesting(false)
    }
  }

  const handleRetry = async (entryId: string) => {
    setRetryingId(entryId)
    try {
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.retryNotify, entryId)
      if (res.history) setHistory(res.history)
      if (res.summary) setSummary(res.summary)
      if (res.ok) {
        toast.success('消息已重新发送成功')
      } else {
        toast.error(res.entry?.diagnosis || res.error || '重试发送失败')
      }
      await onSaved()
    } finally {
      setRetryingId(null)
    }
  }

  const handleClearHistory = async () => {
    const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.clearNotifyHistory)
    if (res.ok) {
      setHistory([])
      if (res.summary) setSummary(res.summary)
      toast.success('推送记录已清空')
      await onSaved()
    } else {
      toast.error(res.error || '清空推送记录失败')
    }
  }

  const handleResetCircuit = async () => {
    const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.resetNotifyCircuit)
    if (res.ok) {
      if (res.summary) setSummary(res.summary)
      toast.success('已解除自动推送熔断限制')
      await onSaved()
    } else {
      toast.error(res.error || '解除熔断失败')
    }
  }

  if (loading) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>正在读取 PushPlus 推送配置...</span>
      </div>
    )
  }

  if (!config || loadError) {
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-xs text-muted-foreground"
        data-testid="notify-config-error"
      >
        <AlertTriangle className="h-5 w-5 text-amber-500" />
        <span>{loadError || '无法读取 PushPlus 推送配置'}</span>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void loadAll()}
          data-testid="notify-config-retry-btn"
        >
          重试加载
        </Button>
      </div>
    )
  }

  const tokenConfigured = config.token_configured || Boolean(tokenInput.trim())
  const circuitOpen = Boolean(summary?.circuit_open)
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="pushplus-settings-panel">
      <ScrollArea className="min-h-0 flex-1 px-5 py-3">
        <div className="space-y-2.5">
          <div className="rounded-lg border p-3 space-y-2">
            <div className="flex items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <BellRing className="h-4 w-4 text-primary" />
                  <span>启用 PushPlus 推送</span>
                  {!config.enabled ? (
                    <Badge variant="secondary" className="text-xs">
                      总开关已暂停
                    </Badge>
                  ) : circuitOpen ? (
                    <Badge variant="destructive" className="text-xs">
                      熔断保护 · {summary?.circuit_code || '受限'}
                    </Badge>
                  ) : config.token_configured ? (
                    <Badge
                      variant="outline"
                      className="border-emerald-500/40 bg-emerald-500/10 text-xs text-emerald-700 dark:text-emerald-300"
                    >
                      已就绪 · {summarizeChannels(selectedChannels)}
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="text-xs">
                      待配置 Token
                    </Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  房间开播时自动推送，支持「仅通知」不录制模式。
                </p>
              </div>
              <Switch
                checked={config.enabled}
                aria-label="启用 PushPlus 推送"
                onCheckedChange={checked => setConfig({ ...config, enabled: checked })}
              />
            </div>

            {circuitOpen && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                <div className="flex items-center gap-2">
                  <ShieldAlert className="h-4 w-4 shrink-0" />
                  <span>
                    {summary?.circuit_reason || 'PushPlus 接口返回限制码，自动推送暂时熔断。'}
                  </span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  onClick={() => void handleResetCircuit()}
                >
                  解除熔断
                </Button>
              </div>
            )}
          </div>

          <div className="rounded-lg border p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="pushplus-token-input" className="text-xs font-medium">
                PushPlus Token
              </Label>
              <div className="flex items-center gap-2">
                {config.token_configured && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs text-destructive"
                    disabled={saving}
                    onClick={() => void handleClearToken()}
                  >
                    <Trash2 className="mr-1 h-3 w-3" />
                    清除 Token
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs text-muted-foreground"
                  onClick={() =>
                    window.ipcRenderer.invoke(
                      IPC_CHANNELS.app.openExternal,
                      'https://www.pushplus.plus/uc-profile.html',
                    )
                  }
                >
                  <ExternalLink className="mr-1 h-3 w-3" />
                  获取 Token
                </Button>
              </div>
            </div>

            <div className="relative">
              <Input
                id="pushplus-token-input"
                data-testid="pushplus-token-input"
                type={showToken ? 'text' : 'password'}
                value={tokenInput}
                onChange={e => setTokenInput(e.target.value)}
                placeholder={
                  config.token_configured
                    ? `已配置 (${config.token_preview})，留空保存不会覆盖`
                    : '粘贴来自 pushplus.plus 的 32 位 Token'
                }
                className="pr-9 font-mono text-xs"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute top-1/2 right-1 h-7 w-7 -translate-y-1/2"
                aria-label={showToken ? '隐藏 Token' : '显示 Token'}
                onClick={() => setShowToken(prev => !prev)}
              >
                {showToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </Button>
            </div>

            <div className="space-y-2 pt-0.5">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-xs">推送渠道（可多选，仅需勾选接收端）</Label>
                <span className="text-xs text-muted-foreground">
                  {selectedChannels.length > 1
                    ? `已选 ${selectedChannels.length} 个渠道，同步群发并按渠道数计次`
                    : '默认单选微信公众号免额外配置'}
                </span>
              </div>

              <div className="flex flex-wrap gap-2">
                {CHANNEL_OPTIONS.map(opt => {
                  const selected = selectedChannels.includes(opt.value)
                  return (
                    <Button
                      key={opt.value}
                      type="button"
                      size="sm"
                      variant={selected ? 'secondary' : 'outline'}
                      aria-pressed={selected}
                      data-testid={`pushplus-channel-${opt.value}`}
                      className={cn(
                        'h-8 px-3 text-xs font-normal transition-colors',
                        selected &&
                          'border-primary/40 bg-primary/10 font-medium text-primary hover:bg-primary/15',
                      )}
                      onClick={() => toggleChannel(opt.value)}
                    >
                      {selected && <Check className="mr-1.5 h-3.5 w-3.5" />}
                      {opt.label}
                    </Button>
                  )
                })}
              </div>

              {(selectedChannels.includes('webhook') || selectedChannels.includes('cp')) && (
                <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
                  {selectedChannels.includes('webhook') && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="pushplus-option-webhook" className="text-xs">
                          Webhook 编码
                        </Label>
                        {config.channel_options_configured?.webhook && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-xs text-destructive"
                            disabled={saving}
                            onClick={() => void handleClearChannelOption('webhook')}
                            data-testid="pushplus-clear-webhook-btn"
                          >
                            清除
                          </Button>
                        )}
                      </div>
                      <Input
                        id="pushplus-option-webhook"
                        data-testid="pushplus-option-webhook"
                        value={channelOptionInputs.webhook ?? ''}
                        onChange={e => updateChannelOption('webhook', e.target.value)}
                        placeholder={
                          config.channel_options_configured?.webhook
                            ? `已配置 (${config.channel_options_preview?.webhook || '已隐藏'})，留空保存不会覆盖`
                            : '填写 PushPlus 后台 Webhook 编码'
                        }
                        className="font-mono text-xs"
                      />
                    </div>
                  )}
                  {selectedChannels.includes('cp') && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="pushplus-option-cp" className="text-xs">
                          企业微信应用编码（可选）
                        </Label>
                        {config.channel_options_configured?.cp && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-xs text-destructive"
                            disabled={saving}
                            onClick={() => void handleClearChannelOption('cp')}
                            data-testid="pushplus-clear-cp-btn"
                          >
                            清除
                          </Button>
                        )}
                      </div>
                      <Input
                        id="pushplus-option-cp"
                        data-testid="pushplus-option-cp"
                        value={channelOptionInputs.cp ?? ''}
                        onChange={e => updateChannelOption('cp', e.target.value)}
                        placeholder={
                          config.channel_options_configured?.cp
                            ? `已配置 (${config.channel_options_preview?.cp || '已隐藏'})，留空保存不会覆盖`
                            : '默认企业微信可留空'
                        }
                        className="font-mono text-xs"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="rounded-lg border p-3 space-y-2">
            <div className="text-xs font-medium">附加告警与防打扰规则</div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <div className="flex items-center justify-between rounded-md border px-2.5 py-1.5 text-xs">
                <Label
                  htmlFor="pushplus-evt-live-end"
                  className="text-xs font-normal cursor-pointer"
                >
                  下播通知
                </Label>
                <Switch
                  id="pushplus-evt-live-end"
                  checked={config.notify_on_live_end}
                  onCheckedChange={checked => setConfig({ ...config, notify_on_live_end: checked })}
                />
              </div>
              <div className="flex items-center justify-between rounded-md border px-2.5 py-1.5 text-xs">
                <Label
                  htmlFor="pushplus-evt-disk-low"
                  className="text-xs font-normal cursor-pointer"
                >
                  磁盘不足告警
                </Label>
                <Switch
                  id="pushplus-evt-disk-low"
                  checked={config.notify_on_disk_low}
                  onCheckedChange={checked => setConfig({ ...config, notify_on_disk_low: checked })}
                />
              </div>
              <div className="flex items-center justify-between rounded-md border px-2.5 py-1.5 text-xs">
                <Label
                  htmlFor="pushplus-evt-rec-error"
                  className="text-xs font-normal cursor-pointer"
                >
                  录制异常告警
                </Label>
                <Switch
                  id="pushplus-evt-rec-error"
                  checked={config.notify_on_recording_error}
                  onCheckedChange={checked =>
                    setConfig({ ...config, notify_on_recording_error: checked })
                  }
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2.5 pt-0.5 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor="pushplus-cooldown" className="text-xs">
                  同房间冷却（秒）
                </Label>
                <Input
                  id="pushplus-cooldown"
                  type="number"
                  min={0}
                  max={86400}
                  value={config.cooldown_sec}
                  onChange={e =>
                    setConfig({
                      ...config,
                      cooldown_sec: Math.max(0, Number.parseInt(e.target.value || '0', 10) || 0),
                    })
                  }
                  className="h-8 font-mono text-xs"
                />
              </div>

              <div className="col-span-2 space-y-1">
                <div className="flex items-center justify-between">
                  <Label className="text-xs">免打扰时段（自动跳过夜间推送）</Label>
                  <Switch
                    aria-label="启用免打扰时段"
                    checked={config.quiet_hours_enabled}
                    onCheckedChange={checked =>
                      setConfig({ ...config, quiet_hours_enabled: checked })
                    }
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <QuietTimeSelect
                    disabled={!config.quiet_hours_enabled}
                    value={config.quiet_start}
                    hourLabel="免打扰开始小时"
                    minuteLabel="免打扰开始分钟"
                    hourTestId="pushplus-quiet-start-select"
                    minuteTestId="pushplus-quiet-start-minute-select"
                    onChange={quiet_start => setConfig({ ...config, quiet_start })}
                  />
                  <span className="shrink-0 text-xs text-muted-foreground">至</span>
                  <QuietTimeSelect
                    disabled={!config.quiet_hours_enabled}
                    value={config.quiet_end}
                    hourLabel="免打扰结束小时"
                    minuteLabel="免打扰结束分钟"
                    hourTestId="pushplus-quiet-end-select"
                    minuteTestId="pushplus-quiet-end-minute-select"
                    onChange={quiet_end => setConfig({ ...config, quiet_end })}
                  />
                </div>
              </div>
            </div>
          </div>

          <Collapsible
            open={advancedOpen}
            onOpenChange={setAdvancedOpen}
            className="rounded-lg border"
          >
            <CollapsibleTrigger asChild>
              <button
                type="button"
                className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium hover:bg-muted/40 transition-colors"
                data-testid="pushplus-advanced-toggle"
              >
                <span>高级设置（可选 · 模板格式 / 群组 / 自定义文案）</span>
                <div className="flex items-center gap-2 text-xs font-normal text-muted-foreground">
                  <span>
                    {TEMPLATE_OPTIONS.find(opt => opt.value === config.template)?.label}
                    {config.topic.trim() ? ` · 群组 ${config.topic.trim()}` : ''}
                  </span>
                  <ChevronDown
                    className={cn(
                      'h-4 w-4 transition-transform duration-150',
                      advancedOpen && 'rotate-180',
                    )}
                  />
                </div>
              </button>
            </CollapsibleTrigger>
            <CollapsibleContent className="border-t px-3.5 py-3 space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label className="text-xs">消息模板格式</Label>
                  <Select
                    value={config.template}
                    onValueChange={val =>
                      setConfig({ ...config, template: val as PushPlusTemplate })
                    }
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue>
                        {TEMPLATE_OPTIONS.find(opt => opt.value === config.template)?.label}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {TEMPLATE_OPTIONS.map(opt => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="pushplus-topic" className="text-xs">
                    群组编码 Topic（一对多群推可选）
                  </Label>
                  <Input
                    id="pushplus-topic"
                    value={config.topic}
                    onChange={e => setConfig({ ...config, topic: e.target.value })}
                    placeholder="个人推送留空即可"
                    className="font-mono text-xs"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor="pushplus-title-tpl" className="text-xs font-medium">
                    推送文案模板
                  </Label>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs text-muted-foreground">
                      可用变量：{'{anchor} {platform} {title} {url} {time}'}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-muted-foreground"
                      onClick={() =>
                        setConfig({
                          ...config,
                          title_template: DEFAULT_TITLE_TEMPLATE,
                          content_template: DEFAULT_CONTENT_TEMPLATE,
                        })
                      }
                    >
                      恢复默认
                    </Button>
                  </div>
                </div>
                <Input
                  id="pushplus-title-tpl"
                  value={config.title_template}
                  onChange={e => setConfig({ ...config, title_template: e.target.value })}
                  className="text-xs"
                />
                <Textarea
                  rows={3}
                  value={config.content_template}
                  onChange={e => setConfig({ ...config, content_template: e.target.value })}
                  className="font-mono text-xs"
                />
              </div>
            </CollapsibleContent>
          </Collapsible>

          <div className="rounded-lg border p-3.5 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <History className="h-3.5 w-3.5 text-muted-foreground" />
                <span>最近推送记录（{history.length}）</span>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => void loadAll()}
                >
                  <RefreshCw className="mr-1 h-3 w-3" />
                  刷新
                </Button>
                {history.length > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-muted-foreground"
                    onClick={() => void handleClearHistory()}
                  >
                    清空
                  </Button>
                )}
              </div>
            </div>

            {history.length === 0 ? (
              <div className="rounded-md bg-muted/40 px-3 py-4 text-center text-xs text-muted-foreground">
                暂无推送历史。配置 Token 后可点击「发送测试推送」验证微信接收效果。
              </div>
            ) : (
              <div className="divide-y rounded-md border" data-testid="pushplus-history-list">
                {history.slice(0, 12).map(entry => (
                  <div
                    key={entry.id}
                    className="flex items-start justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant={
                            entry.status === 'sent'
                              ? 'outline'
                              : entry.status === 'suppressed'
                                ? 'secondary'
                                : 'destructive'
                          }
                          className={cn(
                            'h-5 px-1.5 text-xs',
                            entry.status === 'sent' &&
                              'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
                          )}
                        >
                          {entry.status === 'sent'
                            ? '已发送'
                            : entry.status === 'suppressed'
                              ? '已跳过'
                              : entry.status === 'circuit_open'
                                ? '已熔断'
                                : '失败'}
                        </Badge>
                        <span className="truncate font-medium">{entry.title}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {formatTimestamp(entry.created_at)}
                        </span>
                        {(entry.endpoint || (entry.latency_ms ?? 0) > 0) && (
                          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                            {[entry.endpoint, entry.latency_ms ? `${entry.latency_ms}ms` : '']
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        )}
                      </div>
                      {entry.diagnosis && (
                        <p className="text-xs text-muted-foreground">{entry.diagnosis}</p>
                      )}
                    </div>
                    {entry.retryable && entry.status !== 'sent' && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 shrink-0 px-2 text-xs"
                        disabled={retryingId === entry.id}
                        onClick={() => void handleRetry(entry.id)}
                      >
                        {retryingId === entry.id ? (
                          <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                        ) : (
                          <RotateCcw className="mr-1 h-3 w-3" />
                        )}
                        重试
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </ScrollArea>

      <div
        className="border-t bg-background px-5 py-2.5 space-y-2"
        data-testid="pushplus-sticky-footer"
      >
        {lastTestEntry && (
          <div
            className={cn(
              'flex items-center gap-2 rounded-md border px-3 py-2 text-xs',
              lastTestEntry.status === 'sent'
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'border-destructive/40 bg-destructive/5 text-destructive',
            )}
            data-testid="pushplus-test-feedback"
          >
            {lastTestEntry.status === 'sent' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            ) : (
              <ShieldAlert className="h-4 w-4 shrink-0" />
            )}
            <span>{lastTestEntry.diagnosis || lastTestEntry.error_message}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="outline"
            disabled={testing || saving || !tokenConfigured}
            onClick={() => void handleTest()}
            data-testid="pushplus-test-btn"
          >
            {testing ? (
              <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
            ) : (
              <Send className="mr-1.5 h-4 w-4" />
            )}
            发送测试推送
          </Button>
          <Button
            disabled={saving || testing}
            onClick={() => void handleSave()}
            data-testid="pushplus-save-btn"
          >
            {saving ? (
              <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
            ) : (
              <Save className="mr-1.5 h-4 w-4" />
            )}
            保存推送配置
          </Button>
        </div>
      </div>
    </div>
  )
}
