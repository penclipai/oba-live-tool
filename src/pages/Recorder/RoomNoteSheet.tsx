import { AlertTriangle, Clipboard, Loader2, Save, Sparkles, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { RecorderRoomTask } from 'shared/electron-api'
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
import { Label } from '@/components/ui/label'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { roomDisplayName } from './recorderModel'
import {
  ConfirmIcon,
  destructiveActionClass,
  fieldHintClass,
  fieldLabelClass,
  Kbd,
  sheetBodyClass,
  sheetContentClass,
  sheetFooterClass,
  sheetHeaderClass,
} from './recorderUi'

const ROOM_NOTE_MAX_LENGTH = 4000
const PRODUCT_TEMPLATE = '商品名：价格/规格\n佣金：金额/单'

interface RoomNoteSheetProps {
  task: RecorderRoomTask | null
  onOpenChange: (open: boolean) => void
  onSave: (id: string, note: string) => Promise<boolean>
}

export function RoomNoteSheet({ task, onOpenChange, onSave }: RoomNoteSheetProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const hydratedTaskIdRef = useRef<string | null>(null)
  const [initialNote, setInitialNote] = useState('')
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState('')
  const [discardOpen, setDiscardOpen] = useState(false)
  const [clearOpen, setClearOpen] = useState(false)

  useEffect(() => {
    if (!task) {
      hydratedTaskIdRef.current = null
      return
    }
    if (hydratedTaskIdRef.current === task.id) return
    const nextNote = task.room_note || ''
    hydratedTaskIdRef.current = task.id
    setInitialNote(nextNote)
    setDraft(nextNote)
    setStatus('')
    const frame = window.requestAnimationFrame(() => textareaRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [task])

  const note = draft.trim() ? draft : ''
  const dirty = note !== initialNote

  const requestClose = () => {
    if (saving) return
    if (dirty) {
      setDiscardOpen(true)
      return
    }
    onOpenChange(false)
  }

  const persistSave = async (value: string) => {
    if (!task || saving) return
    setSaving(true)
    setStatus('')
    try {
      const saved = await onSave(task.id, value)
      if (!saved) {
        setStatus('保存失败，请检查连接后重试。')
        return
      }
      setInitialNote(value)
      onOpenChange(false)
    } catch {
      setStatus('保存失败，请检查连接后重试。')
    } finally {
      setSaving(false)
    }
  }

  const handleSave = () => {
    if (!dirty || saving) return
    if (!note && initialNote) {
      setClearOpen(true)
      return
    }
    void persistSave(note)
  }

  const copyNote = async () => {
    if (!draft) return
    try {
      await navigator.clipboard.writeText(draft)
      setStatus('已复制全文。')
    } catch {
      textareaRef.current?.focus()
      textareaRef.current?.select()
      setStatus('已选中全文，请按 Ctrl + C 复制。')
    }
  }

  const insertTemplate = () => {
    const prefix = draft && !draft.endsWith('\n') ? '\n\n' : ''
    const next = `${draft}${prefix}${PRODUCT_TEMPLATE}`
    if (next.length > ROOM_NOTE_MAX_LENGTH) {
      setStatus('剩余字数不足，无法插入商品模板。')
      return
    }
    setDraft(next)
    setStatus('')
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(next.length - PRODUCT_TEMPLATE.length, next.length)
    })
  }

  return (
    <>
      <Sheet
        open={task !== null}
        onOpenChange={open => {
          if (!open) requestClose()
        }}
      >
        <SheetContent
          side="right"
          className={cn(sheetContentClass, 'sm:max-w-lg')}
          data-testid="room-note-sheet"
        >
          {task && (
            <>
              <SheetHeader className={sheetHeaderClass}>
                <SheetTitle className="truncate text-base">房间备注</SheetTitle>
                <SheetDescription className="truncate text-xs">
                  {roomDisplayName(task)} · {task.platform || '直播源'}
                </SheetDescription>
              </SheetHeader>

              <div className={cn(sheetBodyClass, 'flex flex-col py-5')}>
                <div className="mb-2 space-y-1">
                  <Label htmlFor="room-note-input" className={fieldLabelClass}>
                    商品、价格与佣金
                  </Label>
                  <p className={fieldHintClass}>
                    备注仅供本机查看和搜索，不会出现在推送、录像文件名或直播间标题中。
                  </p>
                </div>
                <Textarea
                  ref={textareaRef}
                  id="room-note-input"
                  value={draft}
                  maxLength={ROOM_NOTE_MAX_LENGTH}
                  rows={14}
                  readOnly={saving}
                  placeholder={
                    '可直接粘贴商品和佣金信息，保留换行。\n\n例：卤肥肠：69.9/6斤\n佣金：7.5-8/单'
                  }
                  data-testid="room-note-input"
                  className="min-h-64 flex-1 resize-y font-mono text-sm leading-6"
                  onChange={event => {
                    setDraft(event.target.value)
                    setStatus('')
                  }}
                  onKeyDown={event => {
                    if (
                      !event.nativeEvent.isComposing &&
                      (event.ctrlKey || event.metaKey) &&
                      event.key === 'Enter'
                    ) {
                      event.preventDefault()
                      handleSave()
                    }
                  }}
                />

                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!draft}
                    onClick={() => void copyNote()}
                    data-testid="room-note-copy"
                  >
                    <Clipboard />
                    复制全文
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={saving}
                    onClick={insertTemplate}
                    data-testid="room-note-insert-template"
                  >
                    <Sparkles />
                    插入商品模板
                  </Button>
                  {draft && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={saving}
                      className="ml-auto text-red-600 hover:bg-red-500/10 hover:text-red-600 dark:text-red-400 dark:hover:text-red-400"
                      onClick={() => setClearOpen(true)}
                      data-testid="room-note-clear"
                    >
                      <Trash2 />
                      清空
                    </Button>
                  )}
                </div>

                <p
                  className="mt-2 min-h-5 text-xs leading-5 text-muted-foreground"
                  data-testid="room-note-status"
                  role="status"
                >
                  {status}
                </p>
              </div>

              <div className={cn(sheetFooterClass, 'justify-between')}>
                <div className="flex items-center gap-3 text-xs text-muted-foreground">
                  <span className="font-mono tabular-nums" data-testid="room-note-count">
                    {draft.length}/{ROOM_NOTE_MAX_LENGTH}
                  </span>
                  <span className="hidden items-center gap-1 sm:inline-flex">
                    <Kbd>Ctrl</Kbd>
                    <span aria-hidden="true">+</span>
                    <Kbd>Enter</Kbd>
                    <span className="ml-0.5">保存</span>
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="outline" disabled={saving} onClick={requestClose}>
                    取消
                  </Button>
                  <Button
                    disabled={!dirty || saving}
                    onClick={handleSave}
                    data-testid="room-note-save"
                  >
                    {saving ? <Loader2 className="animate-spin" /> : <Save />}
                    保存备注
                  </Button>
                </div>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>

      <AlertDialog open={discardOpen} onOpenChange={setDiscardOpen}>
        <AlertDialogContent data-testid="room-note-discard-dialog">
          <AlertDialogHeader>
            <ConfirmIcon icon={AlertTriangle} tone="warning" />
            <AlertDialogTitle>放弃未保存的备注？</AlertDialogTitle>
            <AlertDialogDescription>关闭后，本次修改不会保存。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving}>继续编辑</AlertDialogCancel>
            <AlertDialogAction
              className={destructiveActionClass}
              onClick={() => {
                setDiscardOpen(false)
                onOpenChange(false)
              }}
              data-testid="room-note-discard"
            >
              放弃修改
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={clearOpen} onOpenChange={setClearOpen}>
        <AlertDialogContent data-testid="room-note-clear-dialog">
          <AlertDialogHeader>
            <ConfirmIcon icon={Trash2} tone="danger" />
            <AlertDialogTitle>清空房间备注？</AlertDialogTitle>
            <AlertDialogDescription>
              {initialNote
                ? '将删除这个房间已保存的备注和当前草稿。'
                : '将清空当前尚未保存的草稿。'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving}>取消</AlertDialogCancel>
            <AlertDialogAction
              className={destructiveActionClass}
              onClick={() => {
                if (initialNote) {
                  void persistSave('')
                } else {
                  setDraft('')
                  setStatus('')
                }
              }}
              data-testid="room-note-confirm-clear"
            >
              {initialNote ? '确认清空' : '清空草稿'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
