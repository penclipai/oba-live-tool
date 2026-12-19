# Product design context

## Register

product

## Users and purpose

This desktop application supports live commerce operations. The confirmed
audience for the relay screen is a live operator who configures a source before
a broadcast and monitors it while OBS consumes the local stream.

The relay screen should make source selection, quick channel switching,
starting or stopping output, copying the stable OBS address, on-demand visual
verification, and diagnosing stream health immediately understandable.

## Personality

Professional, clear, restrained. Preserve the existing application's visual
vocabulary rather than introduce a separate brand for relay.

## Design principles

- Put the current workflow and its next action ahead of optional configuration.
- Present the three-stage pipeline (upstream source, local relay, OBS intake)
  together with throughput and connection health.
- Surface quick channel presets for pinned or recent rooms and validate links
  immediately on input.
- Use progressive disclosure for advanced parameters, diagnostics, and
  maintenance.
- Pair structured error summaries with direct recovery actions and denoised
  business logs.
- Keep errors recognizable through text as well as color.

## Accessibility and inclusion

Use labeled controls, visible keyboard focus, and keyboard-operable disclosures
with exposed expansion state. Keep primary form and action text at least 14px
and supporting text at least 12px. Respect the existing light/dark theme tokens.

## Boundaries

These decisions were confirmed for the relay UI and recorder workspace (`/relay`
and `/recorder`). Other screens retain their current layout, including the 180px
application log panel. Relay and Recorder default that panel to a compact,
expandable toolbar.

## Live Recorder & Asset Library (`/recorder`)

The recorder screen supports operators who monitor multiple broadcast rooms,
capture streams safely in TS, auto-remux losslessly to MP4 on completion, and
manage or clip recorded media assets without switching apps.

- Each monitored room has a local, searchable multiline note (up to 4,000 characters). The room alias remains independent. Notes stay out of filenames, notifications, and logs. Search shows a product and its following commission line together, with two matches visible before expansion.
- Two sub-views inside `/recorder`: monitor watchlist and a closed-loop disk-backed asset library supporting library roots (add, rename alias, refresh, remove index safely), subfolder CRUD, local media import, file rename/move, current-frame thumbnail capture, lossless Quick Trim, `.srt` Beijing-time seek cues, and batch segment concatenation.
- Progressive disclosure via right slide-over `Sheet` drawers (per-room
  overrides, asset inspector/trimmer, and global settings including the shared
  per-platform Cookie pool shared with Relay).
- Explicit safety states: disk space guard badge, processing lock indicator on
  busy assets, and Recycle Bin deletion only after backend lock verification.
- PushPlus live-start notifications: automatic background monitoring whenever rooms are active (no manual global monitor gate), one unified 4-way per-room mode selector (`自动录制` / `录制 + 通知` / `仅通知` / `已暂停`) supporting notify-only rooms even when disk is low or recording concurrency is full, multi-select channels (`wechat`/`cp`/`webhook`/`sms`/`app` routing single sends to `/send` and multi-channel sends to `/batchSend` with positional `option`), persistent `notify_state.json` restart idempotency, 2-check offline re-arming, 3s multi-room burst merge, 4/min rate limit, and automatic circuit breaking on PushPlus error codes `900`/`905`/`888`.
