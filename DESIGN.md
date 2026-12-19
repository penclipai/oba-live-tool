# Relay visual design

## Theme and typography

Reuse the application's existing Tailwind semantic colors (`background`, `card`,
`muted`, `foreground`, `primary`, `destructive`, `border`, and `ring`), current
font stack, and Radix/shadcn components. Preserve light/dark variants across
the application header, sidebar, and relay workspace. Use monospace for
addresses, throughput counters, and detailed logs only.

The page heading is 24px, primary form and action text is 14px or larger, and
supporting labels are 12px. Error information includes an explicit text label
rather than color alone.

## Layout and spacing

Relay uses 16px main padding, 10-12px separation between sections, and 8-12px
between related controls. One bordered work area contains the three-stage
pipeline strip (upstream source, local relay, OBS intake), source input with
quick-switch presets, compact output controls, and the OBS destination with
on-demand single-frame preview. Internal separators replace stacked and nested
cards.

Flexible rows wrap as the available content width shrinks. Inputs and long
strings must shrink or wrap without pushing the main area horizontally. At
1280x800 and 1024x768, the default collapsed view keeps the pipeline strip,
principal controls, OBS address, and relay log bar visible together.

## Progressive disclosure

Advanced settings (including Cookie clear and local port configuration), LAN
addresses with per-address copy actions, and maintenance begin collapsed.
Cookie input starts at three lines and can resize vertically. Maintenance
distinguishes stopping output from shutting down the backend service and confirms
before disconnecting active OBS clients.

Relay logs begin as a 40px summary toolbar filtered to business events with
count, latest message, and an error count when relevant; the expanded list is
160px high and exposes error-only and HTTP-request filters. Application logs
begin as a 40px toolbar on relay and expand to the existing 180px panel. Logs
continue collecting while collapsed; expansion restores automatic scrolling when
enabled.

## Controls

Use existing buttons, input fields, selects, tooltips, popovers, alert dialogs,
and collapsibles. The primary action adapts cleanly to pipeline state, keeping
stop secondary and backend shutdown destructive inside maintenance. Disclosures
expose expanded state and rotate their chevrons. Preserve visible focus and
accessible names for icon-only controls.

## Recorder (`/recorder`) visual rules

- Reuse existing semantic tokens (`background`, `card`, `muted`, `border`,
  `destructive`) with zero side-stripe borders, gradient text, or decorative
  glassmorphism.
- Room monitoring uses a single bordered list with `divide-y` operational rows
  (`tabular-nums` for timers, bitrates, and byte counters) rather than
  repetitive stacked cards.
- Media assets pair a compact left directory navigation rail (`w-56` to `w-64`,
  stacking cleanly below `md`) with a breadcrumb location bar, a consolidated
  filter popover (`筛选`) beside search (`/`) / sort / select-all, unified
  `prune_missing` refresh semantics, and a 9:16 poster grid or list view. Both
  roots and subfolders expose hover/focus-revealed action menus and right-click
  context menus.
- The asset grid is a uniform wall of 9:16 posters, not a masonry or justified
  layout: recordings are almost all portrait, and a fixed reading order keeps
  Shift range selection, merge order, arrow-key navigation, and drag sources
  stable while the list is polled. Tiles have no card chrome, only a rounded
  poster with a caption underneath. Portrait frames fill the poster; frames
  further from 9:16 (3:4, 1:1, 16:9) are shown whole over a dimmed, blurred copy
  of themselves, never cropped to a sliver. The poster carries the scan data
  (format bottom-left, duration bottom-right, status badges above them, star
  top-right) and reveals selection and action controls on hover, keyboard focus,
  or while a selection exists; pointer-less devices show them permanently.
  Captions scale with the real tile width through container queries: title
  first, then anchor, date, size, and one clipped row of tags. Selection is a
  `ring-primary` outline on the poster. The size slider sets the narrowest
  poster width (88 to 200 px, default 104) and columns stretch to fill the row,
  never fewer than two.
- Recorder's collapsible `录制日志` bar is scoped to the `监控录制` tab so `素材库` gets
  full vertical space without double-stacked log bars; compact content-hugging
  global toasts anchor bottom-left (`bottom-12 left-4`, max `300px`) above the
  40px app log bar so they neither straddle the sidebar divider nor cover right
  slide-over `Sheet` headers or sticky footers.
- Library drawers open inside a right slide-over `Sheet` container containing
  the HTML5 player (with explicit high-contrast light controls on its
  `bg-zinc-950` toolbar), current-frame cover picker, lossless Quick Trim bar
  with live duration preview, `.srt` cue navigation, and disk location actions.
- Always supply explicit single-line labels inside `<SelectValue>` whenever
  `<SelectItem>` includes multi-line descriptions.
- Live-start PushPlus alerts live inside `/recorder`: background polling
  auto-starts whenever any non-paused room exists (replacing manual global
  start/stop and per-row switch/bell clutter with a single 4-way room mode
  selector: `自动录制` / `录制 + 通知` / `仅通知` / `已暂停`), while the fifth `开播推送` tab in
  the settings `Sheet` provides a sticky action footer, 24-hour quiet-hours
  selects, a single master toggle, multi-select channel pills with dynamic
  per-channel option inputs, collapsed advanced template/topic controls, masked
  tokens, delivery diagnostics, and circuit-breaker banners.
