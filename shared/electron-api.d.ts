import type { LogMessage } from 'electron-log'
import type { ProgressInfo, UpdateDownloadedEvent } from 'electron-updater'
import { IPC_CHANNELS } from './ipcChannels'

export interface IpcChannels {
  // LiveControl
  [IPC_CHANNELS.tasks.liveControl.connect]: (params: {
    chromePath?: string
    headless?: boolean
    storageState?: string
    platform: LiveControlPlatform
    account: Account
  }) => boolean
  [IPC_CHANNELS.tasks.liveControl.disconnect]: (accountId: string) => boolean
  [IPC_CHANNELS.tasks.liveControl.disconnectedEvent]: (id: string) => void
  [IPC_CHANNELS.tasks.liveControl.notifyAccountName]: (
    params:
      | {
          ok: true
          accountId: string
          accountName: string | null
        }
      | { ok: false },
  ) => void

  // AutoMessage
  [IPC_CHANNELS.tasks.autoMessage.start]: (accountId: string, config: AutoCommentConfig) => boolean
  [IPC_CHANNELS.tasks.autoMessage.stop]: (accountId: string) => boolean
  [IPC_CHANNELS.tasks.autoMessage.stoppedEvent]: (id: string) => void
  [IPC_CHANNELS.tasks.autoMessage.sendBatchMessages]: (
    accountId: string,
    messages: string[],
    count: number,
  ) => boolean
  [IPC_CHANNELS.tasks.autoMessage.updateConfig]: (
    accountId: string,
    config: Parital<AutoCommentConfig>,
  ) => void

  // AutoPopup
  [IPC_CHANNELS.tasks.autoPopUp.start]: (accountId: string, config: AutoPopupConfig) => boolean
  [IPC_CHANNELS.tasks.autoPopUp.stop]: (accountId: string) => boolean
  [IPC_CHANNELS.tasks.autoPopUp.stoppedEvent]: (id: string) => void
  [IPC_CHANNELS.tasks.autoPopUp.updateConfig]: (
    accountId: string,
    config: Parital<AutoPopupConfig>,
  ) => void
  [IPC_CHANNELS.tasks.autoPopUp.registerShortcuts]: (
    accountId: string,
    shortcuts: { accelerator: string; goodsIds: number[] }[],
  ) => void
  [IPC_CHANNELS.tasks.autoPopUp.unregisterShortcuts]: () => void

  // AutoReply
  [IPC_CHANNELS.tasks.autoReply.startCommentListener]: (
    accountId: string,
    config: CommentListenerConfig,
  ) => boolean
  [IPC_CHANNELS.tasks.autoReply.stopCommentListener]: (accountId: string) => void
  [IPC_CHANNELS.tasks.autoReply.sendReply]: (accountId: string, replyContent: string) => void
  [IPC_CHANNELS.tasks.autoReply.listenerStopped]: (accountId: string) => void
  [IPC_CHANNELS.tasks.autoReply.showComment]: (data: {
    comment: LiveMessage
    accountId: string
  }) => void

  // AIChat
  [IPC_CHANNELS.tasks.aiChat.normalChat]: (params: {
    messages: AIChatMessage[]
    provider: string
    model: string
    apiKey: string
    customBaseURL?: string
  }) => string | null
  [IPC_CHANNELS.tasks.aiChat.testApiKey]: (params: {
    apiKey: string
    provider: string
    customBaseURL?: string
  }) => { success: boolean; models?: string[]; error?: string }
  [IPC_CHANNELS.tasks.aiChat.chat]: (params: {
    messages: AIChatMessage[]
    provider: string
    model: string
    apiKey: string
    customBaseURL?: string
  }) => void
  [IPC_CHANNELS.tasks.aiChat.stream]: (
    data:
      | {
          chunk: string
          type: 'content' | 'reasoning'
        }
      | { done: boolean },
  ) => void
  [IPC_CHANNELS.tasks.aiChat.error]: (data: { error: string }) => void

  // 视频号上墙
  [IPC_CHANNELS.tasks.pinComment]: (params: { accountId: string; content: string }) => void

  // 一键发红包
  [IPC_CHANNELS.tasks.redPacket.send]: (accountId: string, duration: string) => boolean

  // 转播
  [IPC_CHANNELS.tasks.relay.start]: () => Promise<RelayServiceStatus>
  [IPC_CHANNELS.tasks.relay.status]: (resolve?: boolean) => Promise<RelayServiceStatus>
  [IPC_CHANNELS.tasks.relay.updateSettings]: (
    settings: Partial<RelaySettings> & { resolve?: boolean; enable_stream?: boolean },
  ) => Promise<RelayServiceStatus>
  [IPC_CHANNELS.tasks.relay.control]: (action: 'start' | 'stop') => Promise<RelayServiceStatus>
  [IPC_CHANNELS.tasks.relay.shutdown]: () => Promise<{
    ok: boolean
    message?: string
    error?: string
  }>
  [IPC_CHANNELS.tasks.relay.openPanel]: () => Promise<{ ok: boolean; error?: string }>
  [IPC_CHANNELS.tasks.relay.preview]: () => Promise<RelayPreviewResult>
  [IPC_CHANNELS.tasks.relay.setPort]: (port: number) => Promise<RelayServiceStatus>

  // 录制
  [IPC_CHANNELS.tasks.recorder.status]: (autoStart?: boolean) => Promise<RecorderServiceStatus>
  [IPC_CHANNELS.tasks.recorder.setMonitor]: (running: boolean) => Promise<RecorderServiceStatus>
  [IPC_CHANNELS.tasks.recorder.stopAll]: (options?: {
    pauseMonitors?: boolean
  }) => Promise<RecorderServiceStatus>
  [IPC_CHANNELS.tasks.recorder.addTasks]: (
    items: RecorderAddTaskInput[],
  ) => Promise<RecorderMutationResult<{ added: number; skipped: number }>>
  [IPC_CHANNELS.tasks.recorder.updateTask]: (
    id: string,
    patch: RecorderUpdateTaskInput,
  ) => Promise<RecorderServiceStatus>
  [IPC_CHANNELS.tasks.recorder.deleteTask]: (id: string) => Promise<RecorderServiceStatus>
  [IPC_CHANNELS.tasks.recorder.controlTask]: (
    id: string,
    action: 'start' | 'stop',
  ) => Promise<RecorderServiceStatus>
  [IPC_CHANNELS.tasks.recorder.updateSettings]: (
    patch: Partial<RecorderSettings>,
  ) => Promise<RecorderServiceStatus>
  [IPC_CHANNELS.tasks.recorder.selectSaveDir]: () => Promise<{
    ok: boolean
    canceled?: boolean
    path?: string
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.openSaveDir]: () => Promise<{ ok: boolean; error?: string }>
  [IPC_CHANNELS.tasks.recorder.updateCookies]: (payload: {
    updates?: Record<string, string>
    clear?: string[]
  }) => Promise<{
    ok: boolean
    configured_platforms?: string[]
    shared_cookies?: Record<string, boolean>
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.listAssets]: (filter?: RecorderAssetFilter) => Promise<{
    ok: boolean
    assets: MediaAsset[]
    all_tags?: string[]
    all_platforms?: string[]
    total_bytes?: number
    total_duration_sec?: number
    mediaBaseUrl: string
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.updateAsset]: (
    id: string,
    patch: { title?: string; starred?: boolean; tags?: string[]; note?: string },
  ) => Promise<{ ok: boolean; asset?: MediaAsset; error?: string }>
  [IPC_CHANNELS.tasks.recorder.batchUpdateAssets]: (
    ids: string[],
    patch: { starred?: boolean; add_tags?: string[]; remove_tags?: string[] },
  ) => Promise<{ ok: boolean; assets?: MediaAsset[]; error?: string }>
  [IPC_CHANNELS.tasks.recorder.trimAsset]: (payload: {
    id: string
    start_sec: number
    end_sec: number
    title?: string
    tags?: string[]
  }) => Promise<{ ok: boolean; asset?: MediaAsset; error?: string }>
  [IPC_CHANNELS.tasks.recorder.concatAssets]: (payload: {
    ids: string[]
    title?: string
  }) => Promise<{ ok: boolean; asset?: MediaAsset; error?: string }>
  [IPC_CHANNELS.tasks.recorder.remuxAsset]: (payload: {
    id: string
    reencode_h264?: boolean
    delete_raw?: boolean
  }) => Promise<{ ok: boolean; asset?: MediaAsset; error?: string }>
  [IPC_CHANNELS.tasks.recorder.remuxAssets]: (payload: {
    ids: string[]
    reencode_h264?: boolean
    delete_raw?: boolean
  }) => Promise<RemuxBatchResult>
  [IPC_CHANNELS.tasks.recorder.deleteAsset]: (
    id: string,
    trashFile?: boolean,
    permanent?: boolean,
  ) => Promise<{
    ok: boolean
    partial?: boolean
    recycleUnavailable?: boolean
    commitPending?: boolean
    leaseId?: string
    trashedPaths?: string[]
    failedFiles?: Array<{ path: string; error: string }>
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.retryDeleteCommit]: (payload: {
    id: string
    leaseId: string
    trashedPaths: string[]
    failedPaths?: string[]
  }) => Promise<{
    ok: boolean
    partial?: boolean
    commitPending?: boolean
    leaseId?: string
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.batchDeleteAssets]: (
    ids: string[],
    trashFile?: boolean,
    permanent?: boolean,
  ) => Promise<{
    ok: boolean
    deletedIds: string[]
    failed: Array<{ id: string; error: string }>
    recycleUnavailable?: boolean
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.renameAsset]: (payload: {
    id: string
    new_name: string
    sync_title?: boolean
  }) => Promise<{ ok: boolean; asset?: MediaAsset; error?: string }>
  [IPC_CHANNELS.tasks.recorder.moveAssets]: (payload: {
    ids: string[]
    target_dir: string
  }) => Promise<{
    ok: boolean
    moved?: MediaAsset[]
    skipped?: Array<{ id: string; reason: string }>
    directories?: AssetDirectoryInfo[]
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.selectImportFiles]: () => Promise<{
    ok: boolean
    canceled?: boolean
    paths?: string[]
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.importAssets]: (payload: {
    files: string[]
    target_dir?: string
  }) => Promise<{
    ok: boolean
    imported?: MediaAsset[]
    skipped?: number
    directories?: AssetDirectoryInfo[]
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.regenerateThumbnail]: (payload: {
    id: string
    seek_sec?: number
  }) => Promise<{ ok: boolean; asset?: MediaAsset; error?: string }>
  [IPC_CHANNELS.tasks.recorder.reprobeAsset]: (
    id: string,
  ) => Promise<{ ok: boolean; asset?: MediaAsset; error?: string }>
  [IPC_CHANNELS.tasks.recorder.pruneMissingAssets]: (directory_id?: string) => Promise<{
    ok: boolean
    removed?: number
    directories?: AssetDirectoryInfo[]
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.listDirectories]: () => Promise<{
    ok: boolean
    directories: AssetDirectoryInfo[]
    unmanaged_assets?: UnmanagedAssetsInfo
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.addDirectory]: (payload: {
    path: string
    name?: string
    auto_scan?: boolean
  }) => Promise<{
    ok: boolean
    directory?: AssetDirectoryInfo
    directories?: AssetDirectoryInfo[]
    scan?: AssetScanSummary | null
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.updateDirectory]: (
    id: string,
    name: string,
  ) => Promise<{
    ok: boolean
    directory?: AssetDirectoryInfo
    directories?: AssetDirectoryInfo[]
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.removeDirectory]: (id: string) => Promise<{
    ok: boolean
    id?: string
    removed_assets?: number
    directories?: AssetDirectoryInfo[]
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.scanDirectories]: (payload?: {
    directory_id?: string
    folder_path?: string
    prune_missing?: boolean
  }) => Promise<{
    ok: boolean
    scan?: AssetScanSummary
    directories?: AssetDirectoryInfo[]
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.setRecordingDirectory]: (directoryId: string) => Promise<{
    ok: boolean
    snapshot?: RecorderSnapshot
    directories?: AssetDirectoryInfo[]
    preserved_directory?: PreservedDirectoryInfo | null
    unmanaged_assets?: UnmanagedAssetsInfo
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.selectDirectory]: () => Promise<{
    ok: boolean
    canceled?: boolean
    path?: string
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.openDirectory]: (
    dirPath: string,
  ) => Promise<{ ok: boolean; error?: string }>
  [IPC_CHANNELS.tasks.recorder.createSubfolder]: (payload: {
    parent_path: string
    name: string
  }) => Promise<{
    ok: boolean
    folder_path?: string
    directories?: AssetDirectoryInfo[]
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.renameSubfolder]: (payload: {
    folder_path: string
    new_name: string
  }) => Promise<{
    ok: boolean
    old_path?: string
    new_path?: string
    updated_assets?: number
    directories?: AssetDirectoryInfo[]
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.deleteSubfolder]: (
    folder_path: string,
    permanent?: boolean,
  ) => Promise<{
    ok: boolean
    recycleUnavailable?: boolean
    folder_path?: string
    removed_assets?: number
    directories?: AssetDirectoryInfo[]
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.getSubtitles]: (id: string) => Promise<{
    ok: boolean
    cues: SubtitleCue[]
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.revealAsset]: (
    id: string,
  ) => Promise<{ ok: boolean; error?: string }>
  [IPC_CHANNELS.tasks.recorder.openAsset]: (id: string) => Promise<{ ok: boolean; error?: string }>
  [IPC_CHANNELS.tasks.recorder.getNotifyConfig]: () => Promise<{
    ok: boolean
    config?: PushPlusConfig
    summary?: PushPlusSummary
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.updateNotifyConfig]: (patch: PushPlusUpdateConfigInput) => Promise<{
    ok: boolean
    config?: PushPlusConfig
    summary?: PushPlusSummary
    snapshot?: RecorderSnapshot
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.testNotify]: (override?: PushPlusUpdateConfigInput) => Promise<{
    ok: boolean
    entry?: PushHistoryEntry
    history?: PushHistoryEntry[]
    summary?: PushPlusSummary
    snapshot?: RecorderSnapshot
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.getNotifyHistory]: () => Promise<{
    ok: boolean
    history: PushHistoryEntry[]
    summary?: PushPlusSummary
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.retryNotify]: (id: string) => Promise<{
    ok: boolean
    entry?: PushHistoryEntry
    history?: PushHistoryEntry[]
    summary?: PushPlusSummary
    snapshot?: RecorderSnapshot
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.clearNotifyHistory]: () => Promise<{
    ok: boolean
    history?: PushHistoryEntry[]
    summary?: PushPlusSummary
    snapshot?: RecorderSnapshot
    error?: string
  }>
  [IPC_CHANNELS.tasks.recorder.resetNotifyCircuit]: () => Promise<{
    ok: boolean
    summary?: PushPlusSummary
    snapshot?: RecorderSnapshot
    error?: string
  }>

  [IPC_CHANNELS.tasks.lanLibrary.listPeers]: () => Promise<LanPeerPublic[]>
  [IPC_CHANNELS.tasks.lanLibrary.refreshPeers]: () => Promise<LanPeerPublic[]>
  [IPC_CHANNELS.tasks.lanLibrary.addManualPeer]: (
    host: string,
    port: number,
  ) => Promise<{ ok: boolean; peer?: LanPeerPublic; error?: string }>
  [IPC_CHANNELS.tasks.lanLibrary.pairPeer]: (
    peerId: string,
    pairingCode: string,
  ) => Promise<{ ok: boolean; peer?: LanPeerPublic; error?: string }>
  [IPC_CHANNELS.tasks.lanLibrary.unpairPeer]: (peerId: string) => Promise<LanPeerPublic[]>
  [IPC_CHANNELS.tasks.lanLibrary.removePeer]: (peerId: string) => Promise<LanPeerPublic[]>
  [IPC_CHANNELS.tasks.lanLibrary.getPeerAssets]: (peerId: string) => Promise<{
    ok: boolean
    assets: LanRemoteAsset[]
    directories: LanRemoteDirectory[]
    assets_revision?: number
    can_manage?: boolean
    error?: string
  }>
  [IPC_CHANNELS.tasks.lanLibrary.pullAssets]: (payload: {
    peerId: string
    assetIds: string[]
    targetDirectoryId: string
  }) => Promise<{ ok: boolean; jobs?: LanTransferJob[]; error?: string }>
  [IPC_CHANNELS.tasks.lanLibrary.pushAssets]: (payload: {
    peerId: string
    assetIds: string[]
    targetDirectoryId?: string
  }) => Promise<{ ok: boolean; jobs?: LanTransferJob[]; error?: string }>
  [IPC_CHANNELS.tasks.lanLibrary.updatePeerAssetMetadata]: (
    peerId: string,
    assetId: string,
    patch: { title?: string; starred?: boolean; tags?: string[]; note?: string },
  ) => Promise<{ ok: boolean; asset?: LanRemoteAsset; error?: string }>
  [IPC_CHANNELS.tasks.lanLibrary.deletePeerAsset]: (
    peerId: string,
    assetId: string,
  ) => Promise<{ ok: boolean; id?: string; error?: string }>
  [IPC_CHANNELS.tasks.lanLibrary.listTransfers]: () => Promise<LanTransferJob[]>
  [IPC_CHANNELS.tasks.lanLibrary.cancelTransfer]: (jobId: string) => Promise<LanTransferJob | null>
  [IPC_CHANNELS.tasks.lanLibrary.retryTransfer]: (jobId: string) => Promise<LanTransferJob | null>
  [IPC_CHANNELS.tasks.lanLibrary.clearFinishedTransfers]: () => Promise<LanTransferJob[]>
  [IPC_CHANNELS.tasks.lanLibrary.getSharingConfig]: () => Promise<{
    ok: boolean
    config?: LanSharingConfigPublic
    error?: string
  }>
  [IPC_CHANNELS.tasks.lanLibrary.updateSharingConfig]: (patch: {
    enabled?: boolean
    device_name?: string
    allow_remote_manage?: boolean
  }) => Promise<{ ok: boolean; config?: LanSharingConfigPublic; error?: string }>
  [IPC_CHANNELS.tasks.lanLibrary.rotatePairingCode]: () => Promise<{
    ok: boolean
    config?: LanSharingConfigPublic
    error?: string
  }>
  [IPC_CHANNELS.tasks.lanLibrary.revokeClients]: (payload: {
    client_id?: string
    all?: boolean
  }) => Promise<{ ok: boolean; config?: LanSharingConfigPublic; error?: string }>
  [IPC_CHANNELS.tasks.lanLibrary.setClientPermission]: (payload: {
    client_id: string
    permission: 'read' | 'manage'
  }) => Promise<{ ok: boolean; config?: LanSharingConfigPublic; error?: string }>
  [IPC_CHANNELS.tasks.lanLibrary.peersUpdated]: (peers: LanPeerPublic[]) => void
  [IPC_CHANNELS.tasks.lanLibrary.transferProgress]: (job: LanTransferJob) => void

  // Updater
  [IPC_CHANNELS.updater.checkUpdate]: () => Promise<
    { latestVersion: string; currentVersion: string; releaseNote?: string } | undefined
  >
  [IPC_CHANNELS.updater.startDownload]: (source: string) => void
  [IPC_CHANNELS.updater.quitAndInstall]: () => void
  [IPC_CHANNELS.updater.updateAvailable]: (info: VersionInfo) => void
  [IPC_CHANNELS.updater.updateError]: (error: ErrorType) => void
  [IPC_CHANNELS.updater.downloadProgress]: (progress: ProgressInfo) => void
  [IPC_CHANNELS.updater.updateDownloaded]: (event?: UpdateDownloadedEvent) => void

  // Chrome
  [IPC_CHANNELS.chrome.selectPath]: () => string | null
  [IPC_CHANNELS.chrome.getPath]: (edge?: boolean) => string | null
  [IPC_CHANNELS.chrome.toggleDevTools]: () => void
  [IPC_CHANNELS.chrome.setPath]: (path: string) => void
  [IPC_CHANNELS.chrome.saveState]: (accountId: string, state: string) => void

  // App
  [IPC_CHANNELS.app.openLogFolder]: () => void
  [IPC_CHANNELS.app.openExternal]: (url: string) => void
  [IPC_CHANNELS.app.notifyUpdate]: (arg: {
    currentVersion: string
    latestVersion: string
    releaseNote?: string
  }) => void
  [IPC_CHANNELS.app.getProviders]: () => Record<string, ProviderInfo>
  [IPC_CHANNELS.app.providersUpdated]: (providers: Record<string, ProviderInfo>) => void
  [IPC_CHANNELS.app.getCloseBehavior]: () => CloseWindowBehavior
  [IPC_CHANNELS.app.setCloseBehavior]: (behavior: CloseWindowBehavior) => CloseWindowBehavior

  [IPC_CHANNELS.account.switch]: (params: { account: Account }) => void

  // Log
  [IPC_CHANNELS.log]: (message: LogMessage) => void
}

export type CloseWindowBehavior = 'minimize-to-tray' | 'quit'

export interface ElectronAPI {
  ipcRenderer: {
    invoke: <Channel extends keyof IpcChannels>(
      channel: Channel,
      ...args: Parameters<IpcChannels[Channel]>
    ) => ReturnType<IpcChannels[Channel]> extends Promise<infer _U>
      ? ReturnType<IpcChannels[Channel]>
      : Promise<ReturnType<IpcChannels[Channel]>>

    send: <Channel extends keyof IpcChannels>(
      channel: Channel,
      ...args: Parameters<IpcChannels[Channel]>
    ) => void

    on: <Channel extends keyof IpcChannels>(
      channel: Channel,
      listener: (...args: Parameters<IpcChannels[Channel]>) => void,
    ) => () => void
  }
}

export interface RelaySettings {
  room_url: string
  quality: string
  output_mode: 'auto' | 'hls' | 'transcode' | 'flv'
  listen_host: string
  port: number
  cookie: string
  upstream_proxy: string
  chunk_size: number
  transcode_preset: string
}

export interface RelayResolveResult {
  ok: boolean
  platform?: string
  is_live: boolean
  anchor_name: string
  title: string
  quality: string
  flv_url: string
  m3u8_url: string
  selected_url: string
  selected_type: string
  codec: string
  hevc: boolean
  output_mode: string
  error: string
  error_code?: string
  resolved_at: number
}

export interface RelayLogEntry {
  seq?: number
  time: number
  level: string
  category?: 'event' | 'http'
  message: string
}

export interface RelayStatusPayload {
  service_id: 'oba-video-relay'
  protocol_version: 1
  settings: RelaySettings
  result: RelayResolveResult | null
  active_clients: number
  stream_enabled: boolean
  stream_generation: number
  source_version: number
  uptime_seconds: number
  bytes_per_sec?: number
  stream_started_at?: number | null
  obs_url: string
  lan_urls: string[]
  logs: RelayLogEntry[]
  pid?: number
  active_recordings?: number
  active_post_processes?: number
  monitor_running?: boolean
  watched_rooms?: number
  shared_cookie_platforms?: string[]
}

export interface RecorderSettings {
  save_dir: string
  folder_by_platform: boolean
  folder_by_author: boolean
  folder_by_date: boolean
  folder_by_title: boolean
  filename_include_title: boolean
  format: 'ts' | 'mp4' | 'flv' | 'mkv' | 'mp3' | 'm4a'
  quality: string
  auto_remux_mp4: boolean
  remux_reencode_h264: boolean
  delete_raw_after_remux: boolean
  split_enabled: boolean
  split_seconds: number
  generate_subtitles: boolean
  poll_interval_sec: number
  max_concurrent_tasks: number
  min_free_gb: number
  proxy_enabled: boolean
  proxy_address: string
  proxy_platforms: string[]
  enable_https_recording: boolean
  desktop_notifications: boolean
}

export interface RecorderDiskInfo {
  save_dir: string
  free_bytes: number
  total_bytes: number
  threshold_bytes: number
  disk_low: boolean
  disk_state?: 'ok' | 'low' | 'unavailable'
  disk_error?: string
}

export type RecorderRoomState =
  | 'idle'
  | 'monitoring'
  | 'starting'
  | 'recording'
  | 'stopping'
  | 'error'

export interface RecorderRoomTask {
  id: string
  room_url: string
  platform: string
  anchor_name: string
  custom_name: string
  room_note: string
  title: string
  monitor_enabled: boolean
  notify_enabled: boolean
  last_notified_at?: number | null
  quality: string
  format: string
  auto_remux_mp4: boolean | null
  split_seconds: number | null
  cookie_override: string
  proxy_override: string
  state: RecorderRoomState
  is_live: boolean
  codec: string
  selected_type: string
  error: string
  error_code: string
  active_asset_id: string
  started_at: number | null
  duration_sec: number
  bytes_written: number
  bitrate_bps: number
  last_checked_at: number | null
  last_check_completed_at?: number | null
  generation: number
  created_at: number
  write_health?: 'idle' | 'connecting' | 'writing' | 'stalled'
}

export interface RecorderAddTaskInput {
  room_url: string
  custom_name?: string
  quality?: string
  format?: string
  monitor_enabled?: boolean
  notify_enabled?: boolean
  cookie_override?: string
  proxy_override?: string
}

export interface RecorderUpdateTaskInput {
  room_url?: string
  custom_name?: string
  room_note?: string
  monitor_enabled?: boolean
  notify_enabled?: boolean
  quality?: string
  format?: string
  auto_remux_mp4?: boolean | null
  split_seconds?: number | null
  cookie_override?: string
  clear_cookie?: boolean
  proxy_override?: string
}

export type PushPlusChannel = 'wechat' | 'webhook' | 'cp' | 'sms' | 'app'
export type PushPlusTemplate = 'html' | 'txt' | 'markdown' | 'json'

export interface PushPlusConfig {
  enabled: boolean
  token_configured: boolean
  token_preview: string
  channels: PushPlusChannel[]
  channel: string
  template: PushPlusTemplate
  topic: string
  webhook: string
  channel_options: Partial<Record<PushPlusChannel, string>>
  channel_options_configured?: Partial<Record<PushPlusChannel, boolean>>
  channel_options_preview?: Partial<Record<PushPlusChannel, string>>
  cooldown_sec: number
  quiet_hours_enabled: boolean
  quiet_start: string
  quiet_end: string
  notify_on_live_start: boolean
  notify_on_live_end: boolean
  notify_on_disk_low: boolean
  notify_on_recording_error: boolean
  title_template: string
  content_template: string
}

export interface PushPlusUpdateConfigInput {
  enabled?: boolean
  token?: string
  clear_token?: boolean
  channels?: PushPlusChannel[]
  channel?: string
  template?: PushPlusTemplate
  topic?: string
  webhook?: string
  channel_options?: Partial<Record<PushPlusChannel, string>>
  clear_channel_options?: PushPlusChannel[]
  cooldown_sec?: number
  quiet_hours_enabled?: boolean
  quiet_start?: string
  quiet_end?: string
  notify_on_live_start?: boolean
  notify_on_live_end?: boolean
  notify_on_disk_low?: boolean
  notify_on_recording_error?: boolean
  title_template?: string
  content_template?: string
}

export interface PushHistoryEntry {
  id: string
  created_at: number
  sent_at: number | null
  event_type: 'live_start' | 'live_end' | 'disk_low' | 'recording_error' | 'test' | string
  title: string
  content: string
  room_ids: string[]
  room_names: string[]
  status: 'pending' | 'sent' | 'failed' | 'suppressed' | 'circuit_open' | string
  error_code: string
  error_message: string
  diagnosis: string
  retryable: boolean
  channels?: string[]
  endpoint?: string
  latency_ms?: number
}

export interface PushPlusSummary {
  enabled: boolean
  token_configured: boolean
  token_preview: string
  channels?: PushPlusChannel[]
  channel: PushPlusChannel | string
  circuit_open: boolean
  circuit_open_until: number
  circuit_code: string
  circuit_reason: string
  pending_count: number
  history_count: number
  recent_failed_count: number
  last_entry: PushHistoryEntry | null
}

export interface RecorderLogEntry {
  seq: number
  time: number
  level: string
  room_id: string
  category?: 'recorder' | 'notify' | string
  message: string
}

export interface RecorderEventEntry {
  seq: number
  time: number
  kind:
    | 'recording_started'
    | 'recording_finished'
    | 'remux_finished'
    | 'disk_low'
    | 'recording_error'
  title: string
  message: string
  room_id: string
  asset_id: string
}

export interface RecorderSnapshot {
  service_id: 'oba-video-recorder'
  protocol_version: 1
  instance_id?: string
  monitor_running: boolean
  monitor_heartbeat_at?: number
  monitor_error?: string
  active_recordings: number
  active_post_processes: number
  queued_remux_ids?: string[]
  asset_count: number
  assets_revision?: number
  directory_count?: number
  missing_asset_count?: number
  unmanaged_assets?: UnmanagedAssetsInfo
  preserved_directory?: PreservedDirectoryInfo | null
  recording_directory?: PreservedDirectoryInfo | null
  disk: RecorderDiskInfo
  settings: RecorderSettings
  shared_cookies: Record<string, boolean>
  notify?: PushPlusSummary | null
  tasks: RecorderRoomTask[]
  logs: RecorderLogEntry[]
  events: RecorderEventEntry[]
}

export interface RecorderServiceStatus {
  ok?: boolean
  stale?: boolean
  lastUpdatedAt?: number
  supported: boolean
  serviceRunning: boolean
  resourceReady: boolean
  mediaBaseUrl: string
  state: RelayServiceStatus['state']
  error?: string
  errorCode?: RelayServiceStatus['errorCode']
  stopped?: boolean
  settingsSaved?: boolean
  configSaveError?: string
  warning?: string
  actionStatus?: string
  actionMessage?: string
  autoRecordRemaining?: number
  data?: RecorderSnapshot
}

export type RecorderMutationResult<TExtra extends Record<string, unknown>> = RecorderServiceStatus &
  TExtra

export interface AssetSubfolderNode {
  name: string
  path: string
  relative_path: string
  depth: number
  asset_count: number
  direct_count: number
  companion_count?: number
  total_bytes: number
}

export interface AssetDirectoryInfo {
  id: string
  name: string
  path: string
  is_default: boolean
  accessible: boolean
  asset_count: number
  direct_count: number
  missing_count: number
  total_bytes: number
  created_at: number
  last_scanned_at: number
  subfolders: AssetSubfolderNode[]
  disk_free_bytes?: number | null
  disk_total_bytes?: number | null
  disk_state?: 'ok' | 'low' | 'critical' | 'unavailable'
}

export interface UnmanagedAssetsInfo {
  count: number
  suggested_paths: string[]
}

export interface PreservedDirectoryInfo {
  id: string
  name: string
  path: string
}

export interface AssetScanSummary {
  added: number
  updated: number
  removed: number
  unchanged: number
  corrupted: number
  offline_directories: number
  scanned_directories: number
}

export type AssetSortKey =
  | 'created_desc'
  | 'created_asc'
  | 'size_desc'
  | 'size_asc'
  | 'duration_desc'
  | 'duration_asc'
  | 'title_asc'
  | 'title_desc'
  | 'container_asc'
  | 'container_desc'

export type AssetDateRange = 'today' | '7d' | '30d'

export interface AssetListFacets {
  tags: string[]
  platforms: string[]
  totalBytes: number
  totalDurationSec: number
}

export interface MediaAsset {
  id: string
  room_id: string
  platform: string
  anchor_name: string
  title: string
  file_path: string
  raw_path: string
  thumb_path: string
  has_thumb: boolean
  thumb_url: string
  subtitle_path: string
  has_subtitles: boolean
  media_url: string
  preview_url: string
  preview_segment_index: number
  preview_segment_count: number
  file_exists: boolean
  directory_id: string
  folder_path: string
  relative_dir: string
  file_name: string
  container: string
  codec: string
  width: number
  height: number
  duration_sec: number
  size_bytes: number
  status: 'writing' | 'processing' | 'ready' | 'corrupted'
  post_progress: number
  post_error: string
  starred: boolean
  tags: string[]
  note: string
  parent_asset_id: string
  clip_range: [number, number] | null
  file_mtime_ns: number
  source: 'recorded' | 'imported' | 'clip' | 'merged' | string
  created_at: number
  updated_at: number
}

export interface RecorderAssetFilter {
  room_id?: string
  directory_id?: string
  folder_path?: string
  recursive?: boolean
  platform?: string
  container?: string
  starred?: boolean
  tag?: string
  source?: string
  missing?: boolean
  date_range?: AssetDateRange
  created_after?: number
  sort?: AssetSortKey
  q?: string
}

export type RemuxSkipReason =
  | 'not_found'
  | 'busy'
  | 'already_mp4'
  | 'unsupported_container'
  | 'file_missing'
  | 'shutting_down'

export interface RemuxBatchResult {
  ok: boolean
  queuedIds: string[]
  alreadyQueuedIds: string[]
  skipped: Array<{ id: string; reason: RemuxSkipReason }>
  error?: string
}

export interface SubtitleCue {
  index: number
  start_sec: number
  end_sec: number
  text: string
}

export interface LanPeerPublic {
  id: string
  host: string
  port: number
  deviceId: string
  deviceName: string
  online: boolean
  paired: boolean
  source: 'mdns' | 'manual'
  lastSeenAt: number
}

export interface LanRemoteAsset {
  id: string
  title: string
  anchor_name: string
  platform: string
  status: string
  size_bytes: number
  duration_sec: number
  created_at: number
  updated_at: number
  starred: boolean
  tags: string[]
  note: string
  directory_id: string
  directory_name: string
  media_ext: string
  has_thumb: boolean
  width: number
  height: number
  container: string
  codec: string
  lan_thumb_url: string
  lan_media_url: string
  lan_preview_url: string
  thumb_url: string
  media_url: string
  preview_url: string
}

export interface LanRemoteDirectory {
  id: string
  name: string
  is_recording_target: boolean
  accessible?: boolean
}

export interface LanTransferJob {
  jobId: string
  direction: 'pull' | 'push'
  peerId: string
  peerName: string
  assetId: string
  title: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  bytesDownloaded: number
  bytesTransferred: number
  totalBytes: number
  speedBps: number
  error?: string
}

export interface LanSharingConfigPublic {
  ok?: boolean
  enabled: boolean
  device_id: string
  device_name: string
  pairing_code: string
  allow_remote_manage: boolean
  port: number
  lan_urls: string[]
  paired_clients: Array<{
    client_id: string
    client_name: string
    permission: 'read' | 'manage'
    created_at: number
    last_seen_at: number
  }>
}

export interface RelayPreviewResult {
  ok: boolean
  imageDataUrl?: string
  width?: number
  height?: number
  hasAudio?: boolean
  error?: string
}

export interface RelayServiceStatus {
  supported: boolean
  serviceRunning: boolean
  resourceReady: boolean
  panelUrl: string
  port?: number
  state: 'stopped' | 'starting' | 'running' | 'stopping' | 'unknown'
  error?: string
  monitorRestored?: boolean
  monitorRestorePending?: boolean
  monitorRestoreError?: string
  errorCode?:
    | 'unsupported'
    | 'resource-missing'
    | 'refused'
    | 'timeout'
    | 'http'
    | 'invalid-service'
    | 'startup'
    | 'operation'
    | 'shell'
  data?: RelayStatusPayload
}
