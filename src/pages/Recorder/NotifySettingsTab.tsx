import {
  BellRing,
  CheckCircle2,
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

interface NotifySettingsTabProps {
  active: boolean
  onSaved: () => Promise<void>
}

const CHANNEL_OPTIONS: Array<{ value: PushPlusChannel; label: string }> = [
  { value: 'wechat', label: '微信公众号（默认）' },
  { value: 'cp', label: '企业微信' },
  { value: 'webhook', label: 'Webhook 回调' },
  { value: 'mail', label: '电子邮箱' },
  { value: 'sms', label: '短信' },
  { value: 'app', label: 'PushPlus App' },
]

const TEMPLATE_OPTIONS: Array<{ value: PushPlusTemplate; label: string }> = [
  { value: 'html', label: 'HTML 卡片' },
  { value: 'markdown', label: 'Markdown' },
  { value: 'txt', label: '纯文本' },
  { value: 'json', label: 'JSON' },
]

function formatTimestamp(ts: number): string {
  if (!ts) return '-'
  const d = new Date(ts * 1000)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

export function NotifySettingsTab({ active, onSaved }: NotifySettingsTabProps) {
  const { toast } = useToast()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const [showToken, setShowToken] = useState(false)
  const [tokenInput, setTokenInput] = useState('')
  const [config, setConfig] = useState<PushPlusConfig | null>(null)
  const [summary, setSummary] = useState<PushPlusSummary | null>(null)
  const [history, setHistory] = useState<PushHistoryEntry[]>([])
  const [lastTestEntry, setLastTestEntry] = useState<PushHistoryEntry | null>(null)

  const loadAll = useCallback(async () => {
    setLoading(true)
    try {
      const [cfgRes, histRes] = await Promise.all([
        window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.getNotifyConfig),
        window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.getNotifyHistory),
      ])
      if (cfgRes.ok && cfgRes.config) {
        setConfig(cfgRes.config)
      }
      if (cfgRes.summary) {
        setSummary(cfgRes.summary)
      } else if (histRes.summary) {
        setSummary(histRes.summary)
      }
      if (histRes.ok) {
        setHistory(histRes.history)
      }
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

  const buildPatch = (): PushPlusUpdateConfigInput => {
    if (!config) return {}
    const patch: PushPlusUpdateConfigInput = {
      enabled: config.enabled,
      channel: config.channel,
      template: config.template,
      topic: config.topic.trim(),
      webhook: config.webhook.trim(),
      cooldown_sec: config.cooldown_sec,
      quiet_hours_enabled: config.quiet_hours_enabled,
      quiet_start: config.quiet_start,
      quiet_end: config.quiet_end,
      notify_on_live_start: config.notify_on_live_start,
      notify_on_live_end: config.notify_on_live_end,
      notify_on_disk_low: config.notify_on_disk_low,
      notify_on_recording_error: config.notify_on_recording_error,
      title_template: config.title_template,
      content_template: config.content_template,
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
      toast.success('PushPlus 开播推送配置已保存')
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
      const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.testNotify, {
        ...(tokenInput.trim() ? { token: tokenInput.trim() } : {}),
        channel: config.channel,
        template: config.template,
        topic: config.topic.trim(),
        webhook: config.webhook.trim(),
        title_template: config.title_template,
        content_template: config.content_template,
      })
      if (res.entry) setLastTestEntry(res.entry)
      if (res.history) setHistory(res.history)
      if (res.summary) setSummary(res.summary)
      if (res.ok) {
        toast.success('测试推送已发送至 PushPlus')
      } else {
        toast.error(res.entry?.diagnosis || res.error || '测试推送失败')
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
    }
  }

  const handleResetCircuit = async () => {
    const res = await window.ipcRenderer.invoke(IPC_CHANNELS.tasks.recorder.resetNotifyCircuit)
    if (res.ok) {
      if (res.summary) setSummary(res.summary)
      toast.success('已解除自动推送熔断限制')
      await onSaved()
    }
  }

  if (loading || !config) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>正在读取 PushPlus 推送配置...</span>
      </div>
    )
  }

  const tokenConfigured = config.token_configured || Boolean(tokenInput.trim())
  const circuitOpen = Boolean(summary?.circuit_open)

  return (
    <div className="space-y-4 pb-2" data-testid="pushplus-settings-panel">
      <div className="rounded-lg border p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2 text-sm font-medium">
              <BellRing className="h-4 w-4 text-primary" />
              <span>启用 PushPlus 推送</span>
              {!config.enabled ? (
                <Badge variant="secondary" className="text-[11px]">
                  总开关已暂停
                </Badge>
              ) : circuitOpen ? (
                <Badge variant="destructive" className="text-[11px]">
                  熔断保护 · {summary?.circuit_code || '受限'}
                </Badge>
              ) : config.token_configured ? (
                <Badge
                  variant="outline"
                  className="border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 text-[11px]"
                >
                  已就绪 · {config.channel}
                </Badge>
              ) : (
                <Badge variant="outline" className="text-[11px]">
                  待配置 Token
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              监控中开启了「开播通知」的直播间从离线转为开播时自动推送，支持只通知不录制房间。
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

      <div className="rounded-lg border p-3.5 space-y-3">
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

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label className="text-xs">推送通道（Channel）</Label>
            <Select
              value={config.channel}
              onValueChange={val => setConfig({ ...config, channel: val as PushPlusChannel })}
            >
              <SelectTrigger className="w-full">
                <SelectValue>
                  {CHANNEL_OPTIONS.find(opt => opt.value === config.channel)?.label}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {CHANNEL_OPTIONS.map(opt => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">消息模板格式</Label>
            <Select
              value={config.template}
              onValueChange={val => setConfig({ ...config, template: val as PushPlusTemplate })}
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
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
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
          <div className="space-y-1.5">
            <Label htmlFor="pushplus-webhook" className="text-xs">
              Webhook / 通道编码（可选）
            </Label>
            <Input
              id="pushplus-webhook"
              value={config.webhook}
              onChange={e => setConfig({ ...config, webhook: e.target.value })}
              placeholder="使用自定义 Webhook 时填写"
              className="font-mono text-xs"
            />
          </div>
        </div>
      </div>

      <div className="rounded-lg border p-3.5 space-y-3">
        <div className="text-xs font-medium">触发事件与防打扰策略</div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="flex items-center justify-between rounded-md border px-3 py-2 text-xs">
            <Label htmlFor="pushplus-evt-live-start" className="text-xs font-normal cursor-pointer">
              直播间开播通知
            </Label>
            <Switch
              id="pushplus-evt-live-start"
              checked={config.notify_on_live_start}
              onCheckedChange={checked => setConfig({ ...config, notify_on_live_start: checked })}
            />
          </div>
          <div className="flex items-center justify-between rounded-md border px-3 py-2 text-xs">
            <Label htmlFor="pushplus-evt-live-end" className="text-xs font-normal cursor-pointer">
              直播间下播通知
            </Label>
            <Switch
              id="pushplus-evt-live-end"
              checked={config.notify_on_live_end}
              onCheckedChange={checked => setConfig({ ...config, notify_on_live_end: checked })}
            />
          </div>
          <div className="flex items-center justify-between rounded-md border px-3 py-2 text-xs">
            <Label htmlFor="pushplus-evt-disk-low" className="text-xs font-normal cursor-pointer">
              磁盘空间不足告警
            </Label>
            <Switch
              id="pushplus-evt-disk-low"
              checked={config.notify_on_disk_low}
              onCheckedChange={checked => setConfig({ ...config, notify_on_disk_low: checked })}
            />
          </div>
          <div className="flex items-center justify-between rounded-md border px-3 py-2 text-xs">
            <Label htmlFor="pushplus-evt-rec-error" className="text-xs font-normal cursor-pointer">
              录制异常失败告警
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

        <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-3">
          <div className="space-y-1.5">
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
              className="font-mono text-xs"
            />
          </div>

          <div className="col-span-2 space-y-1.5">
            <div className="flex items-center justify-between">
              <Label className="text-xs">免打扰时段（自动跳过夜间推送）</Label>
              <Switch
                checked={config.quiet_hours_enabled}
                onCheckedChange={checked => setConfig({ ...config, quiet_hours_enabled: checked })}
              />
            </div>
            <div className="flex items-center gap-2">
              <Input
                type="time"
                disabled={!config.quiet_hours_enabled}
                value={config.quiet_start}
                onChange={e => setConfig({ ...config, quiet_start: e.target.value })}
                className="font-mono text-xs"
              />
              <span className="text-xs text-muted-foreground">至</span>
              <Input
                type="time"
                disabled={!config.quiet_hours_enabled}
                value={config.quiet_end}
                onChange={e => setConfig({ ...config, quiet_end: e.target.value })}
                className="font-mono text-xs"
              />
            </div>
          </div>
        </div>
      </div>

      <div className="rounded-lg border p-3.5 space-y-2.5">
        <div className="flex items-center justify-between">
          <Label htmlFor="pushplus-title-tpl" className="text-xs font-medium">
            推送文案模板
          </Label>
          <span className="text-[11px] font-mono text-muted-foreground">
            可用变量：{'{anchor} {platform} {title} {url} {time}'}
          </span>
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
                        'h-5 px-1.5 text-[10px]',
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
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {formatTimestamp(entry.created_at)}
                    </span>
                  </div>
                  {entry.diagnosis && (
                    <p className="text-[11px] text-muted-foreground">{entry.diagnosis}</p>
                  )}
                </div>
                {entry.retryable && entry.status !== 'sent' && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 shrink-0 px-2 text-[11px]"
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
  )
}
