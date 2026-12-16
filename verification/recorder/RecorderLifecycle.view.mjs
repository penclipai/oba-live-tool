export const title = 'Recorder Lifecycle & Asset Safety'

export const state = v => {
  if (v.appState === 'exited') return 'App Exited'
  if (v.appState === 'exiting') return `Exiting (w=${v.writers}, remux=${v.remuxActive ? 1 : 0})`
  if (v.roomState === 'deleted' && v.assetStatus === 'deleted') return 'Room & Asset Deleted'
  const capture =
    v.roomState === 'recording'
      ? 'Recording'
      : v.roomState === 'stopping'
        ? v.cancelRequested
          ? 'Cancelling Start'
          : 'Stopping Capture'
        : v.roomState === 'starting'
          ? 'Resolving Stream'
          : v.roomState === 'monitoring'
            ? 'Monitoring'
            : v.roomState === 'error'
              ? 'Save Error'
              : v.roomState === 'deleted'
                ? 'Room Deleted'
                : 'Idle'
  const asset =
    v.assetStatus === 'none'
      ? 'NoAsset'
      : v.assetStatus === 'writing'
        ? 'Writing TS'
        : v.assetStatus === 'processing'
          ? v.partFile === 'verified'
            ? 'Part Verified'
            : 'Remuxing Part'
          : v.assetStatus === 'deleted'
            ? 'Asset Deleted'
            : v.userOpActive
              ? 'Trimming Clip'
              : v.finalFile === 'ready'
                ? v.rawFile === 'closed'
                  ? 'MP4 + Raw Ready'
                  : 'MP4 Ready'
                : 'Raw Ready'
  return `${capture} | ${asset}${v.diskLow ? ' [DiskLow]' : ''}`
}

export const group = v => {
  if (v.appState !== 'running') return 'shutdown'
  if (v.diskLow) return 'guard'
  if (v.roomState === 'recording' || v.roomState === 'starting' || v.roomState === 'stopping')
    return 'capture'
  if (v.assetStatus === 'processing' || v.userOpActive) return 'postprocess'
  return 'idle'
}

export const colors = {
  idle: 'blue',
  capture: 'pink',
  postprocess: 'teal',
  guard: 'yellow',
  shutdown: 'tan',
}

export const step = (action, from, to) => {
  const labels = {
    StartMonitoring: 'enable monitor',
    BeginProbe: 'probe stream (no write slot)',
    FinishProbeOffline: 'probe offline',
    BeginResolveForCapture: 'admit live capture slot',
    SpawnWriter: 'start ffmpeg writer',
    AbortStartingBeforeSpawn: 'offline / abort resolve',
    FinishCapture: 'ffmpeg closes raw TS',
    FinishCaptureIndexSaveFail: 'index save failed (slot freed)',
    RequestGracefulStop: 'stop capture',
    BeginRemux: 'start TS -> MP4 remux',
    VerifyPart: 'ffprobe verifies .part',
    AtomicPublishMp4: 'atomic rename .part -> .mp4',
    DeleteRawAfterPublish: 'clean raw TS after publish',
    RemuxFailRollback: 'remux failed, keep raw TS',
    BeginUserClip: 'start quick trim',
    FinishUserClip: 'finish quick trim',
    UserDeleteAsset: 'delete asset',
    UserDeleteRoom: 'delete room',
    DiskBecomesLow: 'disk below threshold',
    DiskRecovers: 'disk recovers',
    DiskGuardStopActive: 'disk guard stops writer',
    BeginAppExit: 'app quit requested',
    CompleteAppExit: 'all workers drained',
    AppRestart: 'app restarts & reconciles',
  }
  return labels[action] ?? action
}
