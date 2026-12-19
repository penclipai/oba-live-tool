import { Clipboard, FileText, Loader2, Save, Sparkles, Trash2 } from 'lucide-react'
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
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Textarea } from '@/components/ui/textarea'
import { roomDisplayName } from './recorderModel'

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
          className="w-full gap-0 p-0 sm:max-w-lg"
          data-testid="room-note-sheet"
        >
          {task && (
            <>
              <SheetHeader className="border-b px-5 py-4">
                <div className="flex items-center gap-2 pr-8">
                  <FileText className="h-4 w-4 text-primary" />
                  <SheetTitle className="truncate">房间备注</SheetTitle>
                </div>
                <SheetDescription className="truncate">
                  {roomDisplayName(task)} · {task.platform || '直播源'}
                </SheetDescription>
              </SheetHeader>

              <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4">
                <div className="mb-3 flex items-start gap-2 rounded-md border border-sky-500/25 bg-sky-500/5 px-3 py-2 text-xs text-sky-900 dark:text-sky-200">
                  <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>备注仅供本机查看和搜索，不会出现在推送、录像文件名或直播间标题中。</span>
                </div>

                <Label htmlFor="room-note-input" className="mb-1.5 text-xs">
                  商品、价格与佣金
                </Label>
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
                <div className="mt-2 flex min-h-5 items-center justify-between gap-3 text-xs text-muted-foreground">
                  <span data-testid="room-note-status" role="status">
                    {status}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums" data-testid="room-note-count">
                    {draft.length}/{ROOM_NOTE_MAX_LENGTH}
                  </span>
                </div>

                <div className="mt-3 flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!draft}
                    onClick={() => void copyNote()}
                    data-testid="room-note-copy"
                  >
                    <Clipboard className="mr-1.5 h-3.5 w-3.5" />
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
                    <Sparkles className="mr-1.5 h-3.5 w-3.5" />
                    插入商品模板
                  </Button>
                  {draft && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={saving}
                      className="text-destructive hover:text-destructive"
                      onClick={() => setClearOpen(true)}
                      data-testid="room-note-clear"
                    >
                      <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                      清空
                    </Button>
                  )}
                </div>
              </div>

              <SheetFooter className="border-t px-5 py-3 sm:flex-row sm:justify-between">
                <span className="hidden text-xs text-muted-foreground sm:inline">
                  Ctrl + Enter 保存
                </span>
                <div className="flex gap-2">
                  <Button variant="outline" disabled={saving} onClick={requestClose}>
                    取消
                  </Button>
                  <Button
                    disabled={!dirty || saving}
                    onClick={handleSave}
                    data-testid="room-note-save"
                  >
                    {saving ? (
                      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                    ) : (
                      <Save className="mr-1.5 h-4 w-4" />
                    )}
                    保存备注
                  </Button>
                </div>
              </SheetFooter>
            </>
          )}
        </SheetContent>
      </Sheet>

      <AlertDialog open={discardOpen} onOpenChange={setDiscardOpen}>
        <AlertDialogContent data-testid="room-note-discard-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>放弃未保存的备注？</AlertDialogTitle>
            <AlertDialogDescription>关闭后，本次修改不会保存。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving}>继续编辑</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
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
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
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
