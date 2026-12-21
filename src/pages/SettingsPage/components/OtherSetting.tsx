import { BugIcon, ExternalLinkIcon, FileTextIcon, Trash2Icon } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { CloseWindowBehavior } from 'shared/electron-api'
import { IPC_CHANNELS } from 'shared/ipcChannels'
import { SimpleIconsGithub } from '@/components/icons/simpleIcons'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useToast } from '@/hooks/useToast'
import { performFullCleanup } from '@/utils/storage'

export function OtherSetting() {
  const { toast } = useToast()
  const [closeBehavior, setCloseBehavior] = useState<CloseWindowBehavior>('minimize-to-tray')
  const [savingCloseBehavior, setSavingCloseBehavior] = useState(false)

  useEffect(() => {
    let active = true
    window.ipcRenderer
      .invoke(IPC_CHANNELS.app.getCloseBehavior)
      .then(value => {
        if (active && (value === 'minimize-to-tray' || value === 'quit')) {
          setCloseBehavior(value)
        }
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  const handleCloseBehaviorChange = async (next: string) => {
    if (next !== 'minimize-to-tray' && next !== 'quit') return
    const previous = closeBehavior
    setCloseBehavior(next)
    setSavingCloseBehavior(true)
    try {
      const saved = await window.ipcRenderer.invoke(IPC_CHANNELS.app.setCloseBehavior, next)
      setCloseBehavior(saved)
      toast.success(
        saved === 'minimize-to-tray'
          ? '关闭主窗口时将最小化到系统托盘'
          : '关闭主窗口时将直接退出程序',
      )
    } catch (error) {
      setCloseBehavior(previous)
      console.error('Failed to save close behavior:', error)
      toast.error('保存关闭窗口设置失败')
    } finally {
      setSavingCloseBehavior(false)
    }
  }

  const handleOpenLogFolder = async () => {
    await window.ipcRenderer.invoke(IPC_CHANNELS.app.openLogFolder)
  }

  const handleOpenGitHub = async () => {
    await window.ipcRenderer.invoke(
      IPC_CHANNELS.app.openExternal,
      'https://github.com/qiutongxue/oba-live-tool',
    )
  }

  const handleOpenIssues = async () => {
    await window.ipcRenderer.invoke(
      IPC_CHANNELS.app.openExternal,
      'https://github.com/qiutongxue/oba-live-tool/issues',
    )
  }

  const handleCleanupStorage = () => {
    try {
      const cleanedCount = performFullCleanup()
      if (cleanedCount === 0) {
        toast.success('没有发现无效数据')
      } else {
        toast.success(`清理完成，共清理了 ${cleanedCount} 条无效数据`)
      }
    } catch (error) {
      console.error('Storage cleanup failed:', error)
      toast.error(`清理失败:${error}`)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>其他设置</CardTitle>
        <CardDescription>更多功能与信息</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-1">
              <h4 className="text-sm font-medium leading-none">关闭主窗口时</h4>
              <p className="text-sm text-muted-foreground">
                最小化到系统托盘可避免误关窗口中断录制、监控或局域网传输
              </p>
            </div>
            <Select
              value={closeBehavior}
              disabled={savingCloseBehavior}
              onValueChange={handleCloseBehaviorChange}
            >
              <SelectTrigger className="w-48 shrink-0" aria-label="关闭主窗口时">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="minimize-to-tray">最小化到系统托盘</SelectItem>
                <SelectItem value="quit">直接退出程序</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center justify-between">
            <div className="space-y-1">
              <h4 className="text-sm font-medium leading-none">运行日志</h4>
              <p className="text-sm text-muted-foreground">查看程序运行日志文件 main.log</p>
            </div>
            <Button variant="outline" size="sm" className="gap-2" onClick={handleOpenLogFolder}>
              <FileTextIcon className="h-4 w-4" />
              打开日志文件夹
            </Button>
          </div>

          <div className="flex items-center justify-between">
            <div className="space-y-1">
              <h4 className="text-sm font-medium leading-none">清理无效数据</h4>
              <p className="text-sm text-muted-foreground">清理废弃的存储数据和孤立的账号数据</p>
            </div>
            <Button variant="outline" size="sm" className="gap-2" onClick={handleCleanupStorage}>
              <Trash2Icon className="h-4 w-4" />
              清理无效数据
            </Button>
          </div>

          <div className="flex items-center justify-between">
            <div className="space-y-1">
              <h4 className="text-sm font-medium leading-none">项目信息</h4>
              <p className="text-sm text-muted-foreground">了解更多项目相关内容</p>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" className="gap-2" onClick={handleOpenGitHub}>
                <SimpleIconsGithub className="h-4 w-4" />
                GitHub
                <ExternalLinkIcon className="h-4 w-4" />
              </Button>
              <Button variant="outline" size="sm" className="gap-2" onClick={handleOpenIssues}>
                <BugIcon className="h-4 w-4" />
                反馈问题
                <ExternalLinkIcon className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
