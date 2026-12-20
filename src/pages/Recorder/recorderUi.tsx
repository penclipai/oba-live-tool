import type { LucideIcon } from 'lucide-react'
import type React from 'react'
import { buttonVariants } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

/*
 * Shared visual vocabulary of the recorder workspace. One surface level (flat bordered panels),
 * one section pattern inside sheets, one quiet icon action, one status dot.
 */

export const panelClass = 'rounded-xl border bg-card text-card-foreground'

export const sheetContentClass = 'flex w-full flex-col gap-0 p-0'
export const sheetHeaderClass = 'shrink-0 space-y-1 border-b px-5 py-4 pr-12 text-left'
export const sheetBodyClass =
  'min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-quiet px-5'
export const sheetFooterClass =
  'flex shrink-0 flex-wrap items-center justify-end gap-2 border-t bg-muted/30 px-5 py-3'

export const fieldLabelClass = 'text-xs font-medium text-muted-foreground'
export const fieldHintClass = 'text-xs leading-relaxed text-muted-foreground'
export const monoValueClass = 'font-mono text-xs tabular-nums'

export const destructiveActionClass = buttonVariants({ variant: 'destructive' })

export type StatusTone = 'recording' | 'live' | 'warning' | 'error' | 'idle' | 'off'

const STATUS_DOT_CLASS: Record<StatusTone, string> = {
  recording: 'bg-emerald-500',
  live: 'bg-sky-500',
  warning: 'bg-amber-500',
  error: 'bg-red-500',
  idle: 'bg-slate-400 dark:bg-slate-500',
  off: 'bg-slate-300 dark:bg-slate-600',
}

export function StatusDot({
  tone,
  pulse = false,
  className,
}: {
  tone: StatusTone
  pulse?: boolean
  className?: string
}) {
  return (
    <span className={cn('relative inline-flex h-2 w-2 shrink-0', className)} aria-hidden="true">
      {pulse && (
        <span
          className={cn(
            'absolute inline-flex h-full w-full rounded-full opacity-60 motion-safe:animate-ping',
            STATUS_DOT_CLASS[tone],
          )}
        />
      )}
      <span className={cn('relative inline-flex h-2 w-2 rounded-full', STATUS_DOT_CLASS[tone])} />
    </span>
  )
}

export function Kbd({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <kbd
      className={cn(
        'inline-flex h-5 min-w-5 items-center justify-center rounded border bg-muted px-1 font-mono text-xs leading-none text-muted-foreground',
        className,
      )}
    >
      {children}
    </kbd>
  )
}

/** A titled group inside a sheet. Groups are separated by hairlines, never boxed. */
export function SheetSection({
  title,
  description,
  action,
  icon: Icon,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<'section'>, 'title'> & {
  title?: React.ReactNode
  description?: React.ReactNode
  action?: React.ReactNode
  icon?: LucideIcon
}) {
  return (
    <section className={cn('space-y-3 border-b py-5 last:border-b-0', className)} {...props}>
      {(title || action) && (
        <div className="flex min-h-7 items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            {title && (
              <h3 className="flex items-center gap-1.5 text-sm font-semibold leading-6">
                {Icon && <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />}
                {title}
              </h3>
            )}
            {description && <p className={fieldHintClass}>{description}</p>}
          </div>
          {action && <div className="flex shrink-0 items-center gap-1.5">{action}</div>}
        </div>
      )}
      {children}
    </section>
  )
}

/** Label and hint on the left, a compact control on the right. */
export function SettingRow({
  label,
  hint,
  htmlFor,
  className,
  children,
}: {
  label: React.ReactNode
  hint?: React.ReactNode
  htmlFor?: string
  className?: string
  children: React.ReactNode
}) {
  return (
    <div className={cn('flex items-center justify-between gap-4 py-1.5', className)}>
      <div className="min-w-0 space-y-0.5">
        <label htmlFor={htmlFor} className="block text-sm leading-5">
          {label}
        </label>
        {hint && <p className={fieldHintClass}>{hint}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  )
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<'div'>, 'title'> & {
  icon: LucideIcon
  title: React.ReactNode
  description?: React.ReactNode
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed px-6 py-14 text-center',
        className,
      )}
      {...props}
    >
      <span className="flex h-11 w-11 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Icon className="h-5 w-5" />
      </span>
      <div className="space-y-1">
        <div className="text-sm font-medium">{title}</div>
        {description && (
          <div className="mx-auto max-w-md text-xs leading-relaxed text-muted-foreground">
            {description}
          </div>
        )}
      </div>
      {children && (
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">{children}</div>
      )}
    </div>
  )
}

/** Icon heading for confirmations, so destructive intent reads before the copy does. */
export function ConfirmIcon({
  icon: Icon,
  tone = 'danger',
}: {
  icon: LucideIcon
  tone?: 'danger' | 'warning' | 'neutral'
}) {
  return (
    <span
      className={cn(
        'mb-1 flex h-10 w-10 items-center justify-center rounded-full',
        tone === 'danger' && 'bg-red-500/10 text-red-600 dark:text-red-400',
        tone === 'warning' && 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
        tone === 'neutral' && 'bg-muted text-muted-foreground',
      )}
      aria-hidden="true"
    >
      <Icon className="h-5 w-5" />
    </span>
  )
}

/** Quiet square icon button with a tooltip. Must be rendered inside a TooltipProvider. */
export function IconAction({
  label,
  tooltip,
  className,
  children,
  ...props
}: React.ComponentProps<'button'> & { label: string; tooltip?: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className={cn(
            'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 [&_svg]:h-4 [&_svg]:w-4',
            className,
          )}
          {...props}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{tooltip ?? label}</TooltipContent>
    </Tooltip>
  )
}
