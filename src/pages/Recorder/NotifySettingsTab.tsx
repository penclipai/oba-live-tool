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
import type React from 'react'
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
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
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
import {
  fieldHintClass,
  fieldLabelClass,
  monoValueClass,
  SettingRow,
  SheetSection,
  StatusDot,
  type StatusTone,
  sheetBodyClass,
  sheetFooterClass,
} from './recorderUi'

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

// `md:text-xs` is required because the shared Input sets `md:text-sm`, which a bare `text-xs` cannot override.
const monoInputClass = 'font-mono text-xs tabular-nums md:text-xs'

const smallActionClass = 'h-7 gap-1.5 px-2 text-xs [&_svg]:size-3.5'

const quietDestructiveClass =
  'text-red-600 hover:bg-red-500/10 hover:text-red-600 dark:text-red-400 dark:hover:text-red-400'

// Wide enough for the longest value ("23 时") plus the chevron, so all four triggers line up.
const quietSelectClass = 'w-[84px] gap-1 px-2.5 font-mono text-xs tabular-nums'

type PillTone = 'ok' | 'warning' | 'error' | 'neutral'

const PILL_TONE_CLASS: Record<PillTone, string> = {
  ok: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  warning: 'bg-amber-500/10 text-amber-700 dark:text-amber-300',
  error: 'bg-red-500/10 text-red-700 dark:text-red-300',
  neutral: 'bg-muted text-muted-foreground',
}

const PILL_DOT_TONE: Record<PillTone, StatusTone> = {
  ok: 'recording',
  warning: 'warning',
  error: 'error',
  neutral: 'off',
}

function StatusPill({ tone, children }: { tone: PillTone; children: React.ReactNode }) {
  return (
    <span
      className={cn(
        'inline-flex h-6 max-w-full items-center gap-1.5 rounded-full px-2.5 text-xs font-medium',
        PILL_TONE_CLASS[tone],
      )}
    >
      <StatusDot tone={PILL_DOT_TONE[tone]} />
      <span className="truncate">{children}</span>
    </span>
  )
}

function historyStatusMeta(status: PushHistoryEntry['status']): {
  label: string
  tone: StatusTone
  textClass: string
} {
  if (status === 'sent') {
    return {
      label: '已发送',
      tone: 'recording',
      textClass: 'text-emerald-700 dark:text-emerald-300',
    }
  }
  if (status === 'suppressed') {
    return { label: '已跳过', tone: 'idle', textClass: 'text-muted-foreground' }
  }
  if (status === 'circuit_open') {
    return { label: '已熔断', tone: 'warning', textClass: 'text-amber-700 dark:text-amber-300' }
  }
  return { label: '失败', tone: 'error', textClass: 'text-red-700 dark:text-red-300' }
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
    <div className="flex items-center gap-1">
      <Select
        disabled={disabled}
        value={hour}
        onValueChange={nextHour => onChange(`${nextHour}:${minute}`)}
      >
        <SelectTrigger
          size="sm"
          aria-label={hourLabel}
          className={quietSelectClass}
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
          size="sm"
          aria-label={minuteLabel}
          className={quietSelectClass}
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
        className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-xs text-muted-foreground"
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
  const webhookSelected = selectedChannels.includes('webhook')
  const cpSelected = selectedChannels.includes('cp')
  const testSent = lastTestEntry?.status === 'sent'
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="pushplus-settings-panel">
      <div className={sheetBodyClass}>
        <SheetSection>
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <label
                  htmlFor="pushplus-enabled-switch"
                  className="flex items-center gap-1.5 text-sm leading-6 font-semibold"
                >
                  <BellRing className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span>启用 PushPlus 推送</span>
                </label>
                {!config.enabled ? (
                  <StatusPill tone="neutral">总开关已暂停</StatusPill>
                ) : circuitOpen ? (
                  <StatusPill tone="error">熔断保护 · {summary?.circuit_code || '受限'}</StatusPill>
                ) : config.token_configured ? (
                  <StatusPill tone="ok">已就绪 · {summarizeChannels(selectedChannels)}</StatusPill>
                ) : (
                  <StatusPill tone="warning">待配置 Token</StatusPill>
                )}
              </div>
              <p className={fieldHintClass}>房间开播时自动推送，支持「仅通知」不录制模式。</p>
            </div>
            <Switch
              id="pushplus-enabled-switch"
              className="mt-0.5"
              checked={config.enabled}
              aria-label="启用 PushPlus 推送"
              onCheckedChange={checked => setConfig({ ...config, enabled: checked })}
            />
          </div>

          {circuitOpen && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-red-500/10 px-3 py-2.5 text-xs text-red-700 dark:text-red-300">
              <div className="flex min-w-0 items-start gap-2">
                <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  {summary?.circuit_reason || 'PushPlus 接口返回限制码，自动推送暂时熔断。'}
                </span>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs text-foreground"
                onClick={() => void handleResetCircuit()}
              >
                解除熔断
              </Button>
            </div>
          )}
        </SheetSection>

        <SheetSection
          title={
            <Label htmlFor="pushplus-token-input" className="text-sm leading-6 font-semibold">
              PushPlus Token
            </Label>
          }
          action={
            <>
              {config.token_configured && (
                <Button
                  variant="ghost"
                  size="sm"
                  className={cn(smallActionClass, quietDestructiveClass)}
                  disabled={saving}
                  onClick={() => void handleClearToken()}
                >
                  <Trash2 />
                  清除 Token
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                className={cn(smallActionClass, 'text-muted-foreground')}
                onClick={() =>
                  window.ipcRenderer.invoke(
                    IPC_CHANNELS.app.openExternal,
                    'https://www.pushplus.plus/uc-profile.html',
                  )
                }
              >
                <ExternalLink />
                获取 Token
              </Button>
            </>
          }
        >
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
              className={cn('pr-10', monoInputClass)}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="absolute top-1/2 right-1 h-7 w-7 -translate-y-1/2 text-muted-foreground [&_svg]:size-3.5"
              aria-label={showToken ? '隐藏 Token' : '显示 Token'}
              onClick={() => setShowToken(prev => !prev)}
            >
              {showToken ? <EyeOff /> : <Eye />}
            </Button>
          </div>
        </SheetSection>

        <SheetSection
          title="推送渠道（可多选，仅需勾选接收端）"
          description={
            selectedChannels.length > 1
              ? `已选 ${selectedChannels.length} 个渠道，同步群发并按渠道数计次`
              : '默认单选微信公众号免额外配置'
          }
        >
          <div className="flex flex-wrap gap-2">
            {CHANNEL_OPTIONS.map(opt => {
              const selected = selectedChannels.includes(opt.value)
              return (
                <Button
                  key={opt.value}
                  type="button"
                  size="sm"
                  variant={selected ? 'default' : 'outline'}
                  aria-pressed={selected}
                  data-testid={`pushplus-channel-${opt.value}`}
                  className={cn(
                    'h-8 gap-1.5 rounded-full px-3 text-xs shadow-none [&_svg]:size-3.5',
                    selected ? 'font-medium' : 'font-normal',
                  )}
                  onClick={() => toggleChannel(opt.value)}
                >
                  {selected && <Check />}
                  {opt.label}
                </Button>
              )
            })}
          </div>

          {(webhookSelected || cpSelected) && (
            <div className={cn('grid gap-3', webhookSelected && cpSelected && 'sm:grid-cols-2')}>
              {webhookSelected && (
                <div className="space-y-1.5">
                  <div className="flex min-h-7 items-center justify-between gap-2">
                    <Label htmlFor="pushplus-option-webhook" className={fieldLabelClass}>
                      Webhook 编码
                    </Label>
                    {config.channel_options_configured?.webhook && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={cn(smallActionClass, quietDestructiveClass)}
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
                    className={monoInputClass}
                  />
                </div>
              )}
              {cpSelected && (
                <div className="space-y-1.5">
                  <div className="flex min-h-7 items-center justify-between gap-2">
                    <Label htmlFor="pushplus-option-cp" className={fieldLabelClass}>
                      企业微信应用编码（可选）
                    </Label>
                    {config.channel_options_configured?.cp && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={cn(smallActionClass, quietDestructiveClass)}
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
                    className={monoInputClass}
                  />
                </div>
              )}
            </div>
          )}
        </SheetSection>

        <SheetSection title="附加告警与防打扰规则">
          <div>
            <SettingRow htmlFor="pushplus-evt-live-end" label="下播通知">
              <Switch
                id="pushplus-evt-live-end"
                checked={config.notify_on_live_end}
                onCheckedChange={checked => setConfig({ ...config, notify_on_live_end: checked })}
              />
            </SettingRow>
            <SettingRow htmlFor="pushplus-evt-disk-low" label="磁盘不足告警">
              <Switch
                id="pushplus-evt-disk-low"
                checked={config.notify_on_disk_low}
                onCheckedChange={checked => setConfig({ ...config, notify_on_disk_low: checked })}
              />
            </SettingRow>
            <SettingRow htmlFor="pushplus-evt-rec-error" label="录制异常告警">
              <Switch
                id="pushplus-evt-rec-error"
                checked={config.notify_on_recording_error}
                onCheckedChange={checked =>
                  setConfig({ ...config, notify_on_recording_error: checked })
                }
              />
            </SettingRow>
            <SettingRow htmlFor="pushplus-cooldown" label="同房间冷却（秒）">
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
                className={cn('h-8 w-24', monoInputClass)}
              />
            </SettingRow>
            <SettingRow htmlFor="pushplus-quiet-enabled" label="免打扰时段（自动跳过夜间推送）">
              <Switch
                id="pushplus-quiet-enabled"
                aria-label="启用免打扰时段"
                checked={config.quiet_hours_enabled}
                onCheckedChange={checked => setConfig({ ...config, quiet_hours_enabled: checked })}
              />
            </SettingRow>
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-1.5 pl-4">
              <span className={fieldLabelClass}>起止时间</span>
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
        </SheetSection>

        <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen} className="border-b">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="-mx-5 flex w-[calc(100%+2.5rem)] items-center justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
              data-testid="pushplus-advanced-toggle"
            >
              <span className="min-w-0 text-sm leading-6 font-semibold">
                高级设置（可选 · 模板格式 / 群组 / 自定义文案）
              </span>
              <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                <span className="max-w-40 truncate">
                  {TEMPLATE_OPTIONS.find(opt => opt.value === config.template)?.label}
                  {config.topic.trim() ? ` · 群组 ${config.topic.trim()}` : ''}
                </span>
                <ChevronDown
                  className={cn(
                    'h-4 w-4 shrink-0 transition-transform duration-150',
                    advancedOpen && 'rotate-180',
                  )}
                />
              </span>
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-4 pt-1 pb-5">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="pushplus-template-select" className={fieldLabelClass}>
                  消息模板格式
                </Label>
                <Select
                  value={config.template}
                  onValueChange={val => setConfig({ ...config, template: val as PushPlusTemplate })}
                >
                  <SelectTrigger id="pushplus-template-select" className="w-full">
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
                <Label htmlFor="pushplus-topic" className={fieldLabelClass}>
                  群组编码 Topic（一对多群推可选）
                </Label>
                <Input
                  id="pushplus-topic"
                  value={config.topic}
                  onChange={e => setConfig({ ...config, topic: e.target.value })}
                  placeholder="个人推送留空即可"
                  className={monoInputClass}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex min-h-7 items-center justify-between gap-2">
                <Label htmlFor="pushplus-title-tpl" className={fieldLabelClass}>
                  推送文案模板
                </Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={cn(smallActionClass, 'text-muted-foreground')}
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
              <Input
                id="pushplus-title-tpl"
                value={config.title_template}
                onChange={e => setConfig({ ...config, title_template: e.target.value })}
                className="text-sm"
              />
              <Textarea
                rows={3}
                value={config.content_template}
                onChange={e => setConfig({ ...config, content_template: e.target.value })}
                className="font-mono text-xs leading-5 md:text-xs"
              />
              <p className={fieldHintClass}>
                可用变量：
                <span className="font-mono">{'{anchor} {platform} {title} {url} {time}'}</span>
              </p>
            </div>
          </CollapsibleContent>
        </Collapsible>

        <SheetSection
          icon={History}
          title={<span>最近推送记录（{history.length}）</span>}
          action={
            <>
              <Button
                variant="ghost"
                size="sm"
                className={cn(smallActionClass, 'text-muted-foreground')}
                onClick={() => void loadAll()}
              >
                <RefreshCw />
                刷新
              </Button>
              {history.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className={cn(smallActionClass, 'text-muted-foreground')}
                  onClick={() => void handleClearHistory()}
                >
                  清空
                </Button>
              )}
            </>
          }
        >
          {history.length === 0 ? (
            <p className={fieldHintClass}>
              暂无推送历史。配置 Token 后可点击「发送测试推送」验证微信接收效果。
            </p>
          ) : (
            <ul className="divide-y" data-testid="pushplus-history-list">
              {history.slice(0, 12).map(entry => {
                const meta = historyStatusMeta(entry.status)
                const transport = [entry.endpoint, entry.latency_ms ? `${entry.latency_ms}ms` : '']
                  .filter(Boolean)
                  .join(' · ')
                const showTransport = Boolean(entry.endpoint || (entry.latency_ms ?? 0) > 0)
                return (
                  <li
                    key={entry.id}
                    className="flex items-start gap-2.5 py-2.5 text-xs first:pt-0 last:pb-0"
                  >
                    <StatusDot tone={meta.tone} className="mt-1" />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-baseline gap-2">
                        <span className={cn(monoValueClass, 'shrink-0 text-muted-foreground')}>
                          {formatTimestamp(entry.created_at)}
                        </span>
                        <span className={cn('shrink-0 font-medium', meta.textClass)}>
                          {meta.label}
                        </span>
                        <span className="min-w-0 truncate">{entry.title}</span>
                      </div>
                      {(entry.diagnosis || showTransport) && (
                        <p className="leading-relaxed text-muted-foreground">
                          {entry.diagnosis}
                          {showTransport && (
                            <span className={cn(monoValueClass, entry.diagnosis && 'ml-2')}>
                              {transport}
                            </span>
                          )}
                        </p>
                      )}
                    </div>
                    {entry.retryable && entry.status !== 'sent' && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className={cn(smallActionClass, '-my-1 shrink-0')}
                        disabled={retryingId === entry.id}
                        onClick={() => void handleRetry(entry.id)}
                      >
                        {retryingId === entry.id ? (
                          <Loader2 className="animate-spin" />
                        ) : (
                          <RotateCcw />
                        )}
                        重试
                      </Button>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </SheetSection>
      </div>

      <div className="shrink-0" data-testid="pushplus-sticky-footer">
        {lastTestEntry && (
          <div
            className={cn(
              'flex items-start gap-2 border-t px-5 py-2 text-xs leading-relaxed',
              testSent
                ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'bg-red-500/10 text-red-700 dark:text-red-300',
            )}
            data-testid="pushplus-test-feedback"
          >
            {testSent ? (
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            ) : (
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            )}
            <span>{lastTestEntry.diagnosis || lastTestEntry.error_message}</span>
          </div>
        )}

        <div className={sheetFooterClass}>
          <Button
            variant="outline"
            disabled={testing || saving || !tokenConfigured}
            onClick={() => void handleTest()}
            data-testid="pushplus-test-btn"
          >
            {testing ? <Loader2 className="animate-spin" /> : <Send />}
            发送测试推送
          </Button>
          <Button
            disabled={saving || testing}
            onClick={() => void handleSave()}
            data-testid="pushplus-save-btn"
          >
            {saving ? <Loader2 className="animate-spin" /> : <Save />}
            保存推送配置
          </Button>
        </div>
      </div>
    </div>
  )
}
