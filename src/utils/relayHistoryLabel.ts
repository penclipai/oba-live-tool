import { detectRelayPlatform, RELAY_PLATFORMS } from './relayPlatform'

const GENERIC_RELAY_LABELS = new Set<string>([
  '自定义直播源',
  'FLV 直链',
  'HLS 直链',
  ...RELAY_PLATFORMS.map(platform => platform.name),
])

export function isGenericRelayLabel(
  label: string | undefined,
  platform?: string,
  url?: string,
): boolean {
  const trimmed = label?.trim() || ''
  if (!trimmed) return true
  if (platform?.trim() && trimmed === platform.trim()) return true
  if (url?.trim() && trimmed === url.trim()) return true
  if (GENERIC_RELAY_LABELS.has(trimmed)) return true
  return Boolean(url?.trim() && trimmed === detectRelayPlatform(url).label)
}

export function buildRelayRoomLabel(
  anchorName: string | undefined,
  title: string | undefined,
  platform?: string,
  url?: string,
): string {
  const cleanAnchor = isGenericRelayLabel(anchorName, platform, url) ? '' : anchorName?.trim() || ''
  const cleanTitle = title?.trim() || ''
  return [cleanAnchor, cleanTitle].filter(Boolean).join(' / ')
}

export function resolveNextHistoryLabel(
  incomingLabel: string | undefined,
  existingLabel: string | undefined,
  platform?: string,
  url?: string,
): string | undefined {
  const cleanIncoming = incomingLabel?.trim() || ''
  if (cleanIncoming && !isGenericRelayLabel(cleanIncoming, platform, url)) return cleanIncoming
  const cleanExisting = existingLabel?.trim() || ''
  if (cleanExisting && !isGenericRelayLabel(cleanExisting, platform, url)) return cleanExisting
  return undefined
}

export function formatRelayUrlFallback(url: string): string {
  const trimmed = url.trim()
  const stripped = trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  return stripped || trimmed
}

export function formatRelayHistoryDisplayName(item: {
  url: string
  alias?: string
  label?: string
  platform?: string
}): string {
  const cleanAlias = item.alias?.trim()
  if (cleanAlias) return cleanAlias
  const cleanLabel = item.label?.trim()
  if (cleanLabel && !isGenericRelayLabel(cleanLabel, item.platform, item.url)) return cleanLabel
  return formatRelayUrlFallback(item.url)
}
