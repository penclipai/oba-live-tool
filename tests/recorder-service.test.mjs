import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const root = path.resolve(import.meta.dirname, '..')
const relayServiceFile = path.join(root, 'electron/main/services/VideoRelayService.ts')
const recorderServiceFile = path.join(root, 'electron/main/services/VideoRecorderService.ts')

function relayPayload(extra = {}) {
  return {
    service_id: 'oba-video-relay',
    protocol_version: 1,
    settings: {
      room_url: '',
      quality: 'OD',
      output_mode: 'auto',
      listen_host: '0.0.0.0',
      port: 5000,
      cookie: '',
      upstream_proxy: '',
      chunk_size: 16384,
      transcode_preset: 'veryfast',
    },
    result: null,
    active_clients: 0,
    stream_enabled: true,
    stream_generation: 0,
    source_version: 0,
    uptime_seconds: 10,
    obs_url: 'http://127.0.0.1:5000/live',
    lan_urls: [],
    logs: [],
    ...extra,
  }
}

function recorderSnapshot(extra = {}) {
  return {
    service_id: 'oba-video-recorder',
    protocol_version: 1,
    monitor_running: false,
    active_recordings: 0,
    active_post_processes: 0,
    asset_count: 0,
    disk: {
      save_dir: 'D:\\recordings',
      free_bytes: 50 * 1024 ** 3,
      total_bytes: 100 * 1024 ** 3,
      threshold_bytes: 2 * 1024 ** 3,
      disk_low: false,
    },
    settings: {
      save_dir: 'D:\\recordings',
      folder_by_platform: true,
      folder_by_author: true,
      folder_by_date: false,
      folder_by_title: false,
      filename_include_title: false,
      format: 'ts',
      quality: 'OD',
      auto_remux_mp4: true,
      remux_reencode_h264: false,
      delete_raw_after_remux: true,
      split_enabled: false,
      split_seconds: 1800,
      generate_subtitles: false,
      poll_interval_sec: 60,
      max_concurrent_tasks: 3,
      min_free_gb: 2.0,
      proxy_enabled: false,
      proxy_address: '',
      proxy_platforms: [],
      enable_https_recording: true,
      desktop_notifications: true,
    },
    shared_cookies: {},
    tasks: [],
    logs: [],
    events: [],
    ...extra,
  }
}

function jsonResponse(body, ok = true, status = 200) {
  const serialized = JSON.stringify(body)
  return {
    ok,
    status,
    json: async () => JSON.parse(serialized),
    text: async () => serialized,
  }
}

function loadServices({
  fetchImpl,
  existsPaths = [],
  files = {},
  trashImpl = async () => {},
  showInFolderImpl = () => {},
} = {}) {
  const notifications = []
  const trashed = []
  const revealed = []
  const opened = []
  const spawnedExecutables = []
  const existingSet = new Set(existsPaths)

  class NotificationMock {
    constructor(opts) {
      this.opts = opts
    }
    show() {
      notifications.push(this.opts)
    }
  }
  NotificationMock.isSupported = () => true

  const removed = []
  const fsMock = {
    existsSync: p => {
      const name = path.basename(String(p))
      return (
        Object.hasOwn(files, p) ||
        existingSet.has(p) ||
        name === 'video-box.exe' ||
        name === 'video-box'
      )
    },
    mkdirSync() {},
    readFileSync: p => {
      if (Object.hasOwn(files, p)) return files[p]
      throw new Error('ENOENT')
    },
    writeFileSync() {},
    promises: {
      lstat: async p => ({
        isDirectory: () => String(p).endsWith('\\') || String(p).includes('Anchor'),
      }),
      unlink: async p => {
        removed.push(p)
        existingSet.delete(p)
      },
      rm: async p => {
        removed.push(p)
        existingSet.delete(p)
      },
    },
  }

  const electron = {
    app: { isPackaged: false, getPath: () => 'profile', getAppPath: () => root },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    Notification: NotificationMock,
    shell: {
      openExternal: async () => {},
      openPath: async target => {
        opened.push(target)
        return ''
      },
      showItemInFolder: target => {
        revealed.push(target)
        showInFolderImpl(target)
      },
      trashItem: async target => {
        await trashImpl(target)
        trashed.push(target)
      },
    },
  }

  const spawn = executable => {
    spawnedExecutables.push(executable)
    if (executable === 'taskkill') return new EventEmitter()
    const child = new EventEmitter()
    Object.assign(child, { exitCode: null, signalCode: null, pid: 1001 })
    return child
  }

  const processMock = {
    ...process,
    platform: 'win32',
    resourcesPath: 'resources',
    env: {},
    default: null,
  }
  processMock.default = processMock

  const relayModule = { exports: {} }
  const compiledRelay = ts.transpileModule(fs.readFileSync(relayServiceFile, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ESNext,
      esModuleInterop: true,
    },
  }).outputText

  vm.runInNewContext(compiledRelay, {
    module: relayModule,
    exports: relayModule.exports,
    require: id => {
      if (id === 'node:child_process') return { spawn }
      if (id === 'node:fs') return fsMock
      if (id === 'node:path') return path
      if (id === 'node:process') return processMock
      if (id === 'electron') return electron
      throw new Error(`Unexpected relay import: ${id}`)
    },
    fetch: fetchImpl,
    AbortController,
    DOMException,
    Error,
    Number,
    Promise,
    Date,
    setTimeout,
    clearTimeout,
  })

  const recorderModule = { exports: {} }
  const compiledRecorder = ts.transpileModule(fs.readFileSync(recorderServiceFile, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ESNext,
      esModuleInterop: true,
    },
  }).outputText

  vm.runInNewContext(compiledRecorder, {
    module: recorderModule,
    exports: recorderModule.exports,
    require: id => {
      if (id === 'node:fs') return fsMock
      if (id === 'node:path') return path
      if (id === 'electron') return electron
      if (id === './VideoRelayService') return relayModule.exports
      throw new Error(`Unexpected recorder import: ${id}`)
    },
    Error,
    Promise,
    Set,
    URLSearchParams,
    JSON,
    Date,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  })

  return {
    VideoRelayService: relayModule.exports.VideoRelayService,
    relayService: relayModule.exports.videoRelayService,
    VideoRecorderService: recorderModule.exports.VideoRecorderService,
    notifications,
    trashed,
    removed,
    revealed,
    opened,
    spawnedExecutables,
  }
}

test('cleanup posts recorder stop-all before taskkill only when owned PID has active recordings', async () => {
  const posts = []
  const h = loadServices({
    fetchImpl: async (url, options = {}) => {
      if (options.method === 'POST') {
        posts.push({ url, body: JSON.parse(options.body || '{}') })
        return jsonResponse({ ok: true })
      }
      return jsonResponse(relayPayload({ pid: 4242, active_recordings: 2 }))
    },
  })

  const service = new h.VideoRelayService()
  const owned = new EventEmitter()
  Object.assign(owned, { exitCode: null, signalCode: null, pid: 4242 })
  service.child = owned

  const origWait = service.waitForExit.bind(service)
  service.waitForExit = async (child, ms) => {
    child.exitCode = 0
    return origWait(child, ms)
  }

  await service.cleanup()
  assert.equal(posts.length, 1)
  assert.ok(posts[0].url.endsWith('/api/recorder/stop-all'))
  assert.equal(posts[0].body.shutdown, true)
})

test('deleteAsset aborts before shell.trashItem when prepare rejects with 409 busy', async () => {
  const targetFile = 'D:\\recordings\\locked.ts'
  const deletePayloads = []
  const h = loadServices({
    existsPaths: [targetFile],
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/assets/delete')) {
        deletePayloads.push(JSON.parse(options.body || '{}'))
        return jsonResponse({ error: '该素材正在录制或后处理中，暂时无法删除。' }, false, 409)
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()
  const res = await recorder.deleteAsset('asset-1', true)
  assert.equal(res.ok, false)
  assert.match(res.error ?? '', /正在录制或后处理中/)
  assert.equal(h.trashed.length, 0)
  assert.equal(deletePayloads[0]?.phase, 'prepare')
})

test('deleteAsset supports lease abort on full failure, partial reconciliation on 2nd failure, and commit timeout retry', async () => {
  const videoFile = 'D:\\recordings\\clip.mp4'
  const srtFile = 'D:\\recordings\\clip.srt'
  let failMode = 'all'
  let commitAttempts = 0
  let simulateCommitTimeoutOnce = false
  const deletePayloads = []
  const h = loadServices({
    existsPaths: [videoFile, srtFile],
    trashImpl: async target => {
      if (failMode === 'all') throw new Error('EACCES file in use')
      if (failMode === 'second' && target === srtFile) throw new Error('EBUSY subtitle locked')
    },
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/assets/delete')) {
        const body = JSON.parse(options.body || '{}')
        deletePayloads.push(body)
        if (body.phase === 'prepare') {
          return jsonResponse({
            ok: true,
            id: 'asset-2',
            lease_id: 'lease-abc',
            dry_run: true,
            file_paths: [videoFile, srtFile],
          })
        }
        if (body.phase === 'abort') {
          return jsonResponse({ ok: true, id: 'asset-2', aborted: true })
        }
        if (body.phase === 'commit') {
          commitAttempts += 1
          if (simulateCommitTimeoutOnce && commitAttempts === 1) {
            throw new DOMException('aborted', 'AbortError')
          }
          if (body.failed_paths?.length) {
            return jsonResponse({
              ok: false,
              partial: true,
              id: 'asset-2',
              trashed_paths: body.trashed_paths,
              failed_paths: body.failed_paths,
            })
          }
          return jsonResponse({ ok: true, id: 'asset-2', file_paths: [videoFile, srtFile] })
        }
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()

  // 1. All trash calls fail -> abort lease, preserve index
  const failed = await recorder.deleteAsset('asset-2', true)
  assert.equal(failed.ok, false)
  assert.equal(failed.partial, false)
  assert.match(failed.error ?? '', /素材索引已保留/)
  assert.equal(deletePayloads.at(-1)?.phase, 'abort')
  assert.equal(deletePayloads.at(-1)?.lease_id, 'lease-abc')

  // 2. Video trashed, SRT fails -> commit partial reconciliation
  failMode = 'second'
  const partial = await recorder.deleteAsset('asset-2', true)
  assert.equal(partial.ok, false)
  assert.equal(partial.partial, true)
  assert.deepEqual(Array.from(partial.trashedPaths), [videoFile])
  assert.equal(partial.failedFiles?.length, 1)
  assert.equal(deletePayloads.at(-1)?.phase, 'commit')
  assert.deepEqual(Array.from(deletePayloads.at(-1)?.failed_paths ?? []), [srtFile])

  // 3. Full success with single commit timeout retry
  failMode = 'none'
  commitAttempts = 0
  simulateCommitTimeoutOnce = true
  h.trashed.length = 0
  const res = await recorder.deleteAsset('asset-2', true)
  assert.equal(res.ok, true)
  assert.equal(commitAttempts, 2)
  assert.deepEqual(JSON.parse(JSON.stringify(h.trashed)), [videoFile, srtFile])
})

test('revealAsset only acts on registered assets and rejects unknown IDs', async () => {
  const registeredFile = 'D:\\recordings\\done.mp4'
  const h = loadServices({
    existsPaths: [registeredFile],
    fetchImpl: async url => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/assets')) {
        return jsonResponse({
          ok: true,
          assets: [{ id: 'asset-known', file_path: registeredFile }],
        })
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()
  const missing = await recorder.revealAsset('../etc/passwd')
  assert.equal(missing.ok, false)
  assert.equal(h.revealed.length, 0)

  const ok = await recorder.revealAsset('asset-known')
  assert.equal(ok.ok, true)
  assert.deepEqual(JSON.parse(JSON.stringify(h.revealed)), [registeredFile])
})

test('desktop notifications fire once per event seq', async () => {
  const events = [
    {
      seq: 1,
      time: 100,
      kind: 'recording_started',
      title: '开始录制',
      message: '主播甲开始录制',
      room_id: 'r1',
      asset_id: 'a1',
    },
    {
      seq: 2,
      time: 120,
      kind: 'recording_finished',
      title: '录制完成',
      message: '已保存 MP4',
      room_id: 'r1',
      asset_id: 'a1',
    },
  ]
  const h = loadServices({
    fetchImpl: async url => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      return jsonResponse(recorderSnapshot({ events }))
    },
  })

  const recorder = new h.VideoRecorderService()
  await recorder.status()
  await recorder.status()
  assert.equal(h.notifications.length, 2)
  assert.equal(h.notifications[0].title, '开始录制')
  assert.equal(h.notifications[1].title, '录制完成')
})

test('status(false) stays passive while status(true) auto-starts sidecar', async () => {
  let startCalls = 0
  let passiveCalls = 0
  const h = loadServices({
    fetchImpl: async url => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      return jsonResponse(recorderSnapshot())
    },
  })
  h.relayService.status = async () => {
    passiveCalls += 1
    return {
      supported: true,
      serviceRunning: false,
      resourceReady: true,
      panelUrl: 'http://127.0.0.1:5000/',
      state: 'stopped',
    }
  }
  h.relayService.start = async () => {
    startCalls += 1
    return {
      supported: true,
      serviceRunning: true,
      resourceReady: true,
      panelUrl: 'http://127.0.0.1:5000/',
      state: 'running',
    }
  }

  const recorder = new h.VideoRecorderService()
  const passive = await recorder.status(false)
  assert.equal(passiveCalls, 1)
  assert.equal(startCalls, 0)
  assert.equal(passive.serviceRunning, false)

  const active = await recorder.status(true)
  assert.equal(startCalls, 1)
  assert.equal(active.serviceRunning, true)
  assert.equal(active.data?.settings.format, 'ts')
})

test('deleteSubfolder respects busy dry-run 409, preserves index on OS trash error, and commits on success', async () => {
  const folder = 'D:\\recordings\\AnchorA'
  let busy = true
  let failTrash = false
  const deletePayloads = []

  const h = loadServices({
    existsPaths: [folder],
    trashImpl: async () => {
      if (failTrash) throw new Error('EACCES locked in Explorer')
    },
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/folders/delete')) {
        const body = JSON.parse(options.body || '{}')
        deletePayloads.push(body)
        if (body.dry_run && busy) {
          return jsonResponse(
            { error: '文件夹内有正在录制或后处理的素材，暂无法删除。' },
            false,
            409,
          )
        }
        if (body.dry_run) {
          return jsonResponse({ ok: true, folder_path: folder, affected_count: 2 })
        }
        return jsonResponse({ ok: true, folder_path: folder, removed_assets: 2, directories: [] })
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()

  const blocked = await recorder.deleteSubfolder(folder)
  assert.equal(blocked.ok, false)
  assert.equal(h.trashed.length, 0)

  busy = false
  failTrash = true
  const osFailed = await recorder.deleteSubfolder(folder)
  assert.equal(osFailed.ok, false)
  assert.match(osFailed.error ?? '', /EACCES/)
  assert.equal(
    deletePayloads.some(p => p.dry_run === false),
    false,
  )

  failTrash = false
  const committed = await recorder.deleteSubfolder(folder)
  assert.equal(committed.ok, true)
  assert.deepEqual(JSON.parse(JSON.stringify(h.trashed)), [folder])
  assert.equal(deletePayloads.at(-1)?.dry_run, false)
  assert.equal(deletePayloads.at(-1)?.mode, 'record_only')
})

test('openDirectory allows only registered roots or subfolders and rejects outside paths', async () => {
  const rootDir = path.resolve('recordings-lib')
  const subDir = path.join(rootDir, 'Douyin')
  const outsideDir = path.resolve('outside-system32')
  const h = loadServices({
    existsPaths: [rootDir, subDir, outsideDir],
    fetchImpl: async url => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/directories')) {
        return jsonResponse({ ok: true, directories: [{ id: 'default', path: rootDir }] })
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()
  const rejected = await recorder.openDirectory(outsideDir)
  assert.equal(rejected.ok, false)
  assert.equal(h.opened.length, 0)

  const ok = await recorder.openDirectory(subDir)
  assert.equal(ok.ok, true)
  assert.deepEqual(JSON.parse(JSON.stringify(h.opened)), [subDir])
})

test('batchDeleteAssets skips busy 409 items and reports partial success', async () => {
  const a1 = 'D:\\recordings\\clip1.mp4'
  const a2 = 'D:\\recordings\\clip2.mp4'
  const h = loadServices({
    existsPaths: [a1, a2],
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/assets/delete')) {
        const body = JSON.parse(options.body || '{}')
        if (body.id === 'busy-id') {
          return jsonResponse({ error: '正在录制中' }, false, 409)
        }
        return jsonResponse({ ok: true, id: body.id, file_paths: [a2] })
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()
  const res = await recorder.batchDeleteAssets(['busy-id', 'ok-id'], true)
  assert.equal(res.ok, true)
  assert.deepEqual(JSON.parse(JSON.stringify(res.deletedIds)), ['ok-id'])
  assert.equal(res.failed.length, 1)
  assert.equal(res.failed[0].id, 'busy-id')
  assert.deepEqual(JSON.parse(JSON.stringify(h.trashed)), [a2])
})

test('PushPlus notify service methods forward masked config, test, retry, history, and circuit reset', async () => {
  const seen = []
  const summary = {
    enabled: true,
    token_configured: true,
    token_preview: 'abcd****wxyz',
    channels: ['wechat'],
    channel: 'wechat',
    circuit_open: false,
    circuit_open_until: 0,
    circuit_code: '',
    circuit_reason: '',
    pending_count: 0,
    history_count: 1,
    recent_failed_count: 0,
    last_entry: null,
  }
  const h = loadServices({
    fetchImpl: async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : null
      seen.push({ url, method: options.method || 'GET', body })
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (
        url.endsWith('/api/recorder/notify/config') &&
        (!options.method || options.method === 'GET')
      ) {
        return jsonResponse({
          ok: true,
          config: {
            enabled: true,
            token_configured: true,
            token_preview: 'abcd****wxyz',
            channels: ['wechat'],
            channel: 'wechat',
            channel_options: {},
          },
          summary,
        })
      }
      if (url.endsWith('/api/recorder/notify/config') && options.method === 'POST') {
        return jsonResponse({
          ok: true,
          config: {
            enabled: true,
            token_configured: true,
            token_preview: 'newt****8888',
            channels: ['wechat', 'webhook'],
            channel: 'wechat,webhook',
            channel_options: { webhook: 'bot1' },
          },
          summary: {
            ...summary,
            channels: ['wechat', 'webhook'],
            channel: 'wechat,webhook',
          },
          snapshot: recorderSnapshot({
            notify: { ...summary, channels: ['wechat', 'webhook'], channel: 'wechat,webhook' },
          }),
        })
      }
      if (url.endsWith('/api/recorder/notify/test')) {
        return jsonResponse({
          ok: true,
          entry: { id: 'h1', status: 'sent' },
          history: [{ id: 'h1', status: 'sent' }],
          summary,
          snapshot: recorderSnapshot(),
        })
      }
      if (url.endsWith('/api/recorder/notify/history')) {
        return jsonResponse({ ok: true, history: [{ id: 'h1', status: 'failed' }], summary })
      }
      if (url.endsWith('/api/recorder/notify/retry')) {
        return jsonResponse({
          ok: true,
          entry: { id: 'h2', status: 'sent' },
          history: [{ id: 'h2', status: 'sent' }],
          summary,
          snapshot: recorderSnapshot(),
        })
      }
      if (url.endsWith('/api/recorder/notify/clear-history')) {
        return jsonResponse({ ok: true, history: [], summary, snapshot: recorderSnapshot() })
      }
      if (url.endsWith('/api/recorder/notify/reset-circuit')) {
        return jsonResponse({ ok: true, summary, snapshot: recorderSnapshot() })
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()
  const cfg = await recorder.getNotifyConfig()
  assert.equal(cfg.ok, true)
  assert.equal(cfg.config.token_preview, 'abcd****wxyz')
  assert.deepEqual(JSON.parse(JSON.stringify(cfg.config.channels)), ['wechat'])
  assert.equal('token' in cfg.config, false)

  const updated = await recorder.updateNotifyConfig({
    token: 'newtok_8888',
    channels: ['wechat', 'webhook'],
    channel_options: { webhook: 'bot1' },
  })
  assert.equal(updated.ok, true)
  assert.equal(updated.config.channel, 'wechat,webhook')
  assert.deepEqual(JSON.parse(JSON.stringify(updated.config.channels)), ['wechat', 'webhook'])
  assert.equal(updated.config.channel_options.webhook, 'bot1')

  const tested = await recorder.testNotify({
    channels: ['wechat', 'webhook'],
    channel_options: { webhook: 'bot1' },
  })
  assert.equal(tested.ok, true)
  assert.equal(tested.entry.status, 'sent')

  const hist = await recorder.getNotifyHistory()
  assert.equal(hist.ok, true)
  assert.equal(hist.history.length, 1)

  const retried = await recorder.retryNotify('h1')
  assert.equal(retried.ok, true)

  const cleared = await recorder.clearNotifyHistory()
  assert.equal(cleared.ok, true)

  const reset = await recorder.resetNotifyCircuit()
  assert.equal(reset.ok, true)

  assert.ok(
    seen.some(item => item.url.endsWith('/api/recorder/notify/retry') && item.body.id === 'h1'),
  )
})

test('status returns ok=false, stale=true, and lastUpdatedAt on timeout, and mutations expose ok=false on error', async () => {
  let failSnapshot = false
  const h = loadServices({
    fetchImpl: async url => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/status')) {
        if (failSnapshot) throw new Error('请求超时。')
        return jsonResponse(recorderSnapshot())
      }
      if (url.endsWith('/api/recorder/settings')) {
        return jsonResponse({ error: '保存失败 HTTP 500' }, false, 500)
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()
  const fresh = await recorder.status(false)
  assert.equal(fresh.ok, true)
  assert.equal(fresh.stale, undefined)
  assert.ok((fresh.lastUpdatedAt ?? 0) > 0)

  failSnapshot = true
  const stale = await recorder.status(false)
  assert.equal(stale.ok, false)
  assert.equal(stale.stale, true)
  assert.ok(stale.data)

  const failedSave = await recorder.updateSettings({ format: 'mp4' })
  assert.equal(failedSave.ok, false)
  assert.match(failedSave.error ?? '', /保存失败/)
})

test('cleanup posts recorder stop-all when active_post_processes > 0 even without active recordings', async () => {
  const posts = []
  const h = loadServices({
    fetchImpl: async (url, options = {}) => {
      if (options.method === 'POST') {
        posts.push({ url, body: JSON.parse(options.body || '{}') })
        return jsonResponse({ ok: true })
      }
      return jsonResponse(
        relayPayload({ pid: 5151, active_recordings: 0, active_post_processes: 1 }),
      )
    },
  })

  const service = new h.VideoRelayService()
  const owned = new EventEmitter()
  Object.assign(owned, { exitCode: null, signalCode: null, pid: 5151 })
  service.child = owned
  const origWait = service.waitForExit.bind(service)
  service.waitForExit = async (child, ms) => {
    child.exitCode = 0
    return origWait(child, ms)
  }

  await service.cleanup()
  assert.equal(posts.length, 1)
  assert.ok(posts[0].url.endsWith('/api/recorder/stop-all'))
  assert.equal(posts[0].body.shutdown, true)
})

test('notifyEvents prioritizes all critical disk_low and recording_error alerts while coalescing routine bursts', async () => {
  const events = [
    {
      seq: 1,
      time: 1,
      kind: 'recording_started',
      title: '开始1',
      message: 'A',
      room_id: 'r1',
      asset_id: 'a1',
    },
    {
      seq: 2,
      time: 2,
      kind: 'recording_started',
      title: '开始2',
      message: 'B',
      room_id: 'r2',
      asset_id: 'a2',
    },
    {
      seq: 3,
      time: 3,
      kind: 'disk_low',
      title: '磁盘不足告警',
      message: 'D盘剩余低于2GB',
      room_id: 'r1',
      asset_id: '',
    },
    {
      seq: 4,
      time: 4,
      kind: 'recording_finished',
      title: '完成3',
      message: 'C',
      room_id: 'r3',
      asset_id: 'a3',
    },
    {
      seq: 5,
      time: 5,
      kind: 'recording_error',
      title: '录制异常',
      message: '推流断开',
      room_id: 'r4',
      asset_id: '',
    },
  ]
  const h = loadServices({
    fetchImpl: async url => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      return jsonResponse(recorderSnapshot({ events }))
    },
  })

  const recorder = new h.VideoRecorderService()
  await recorder.status(false)
  const titles = h.notifications.map(n => n.title)
  assert.ok(titles.includes('磁盘不足告警'))
  assert.ok(titles.includes('录制异常'))
  assert.ok(titles.includes('录制状态更新'))
  assert.equal(h.notifications.length, 3)
})

test('autoStartIfConfigured starts backend only when at least one room has monitor or notify enabled', async () => {
  const tasksPath = path.join('profile', 'video-relay', 'recorder', 'tasks.json')

  const hMissing = loadServices({ fetchImpl: async () => jsonResponse(relayPayload()) })
  assert.equal(await new hMissing.VideoRecorderService().autoStartIfConfigured(), false)
  assert.equal(hMissing.spawnedExecutables.length, 0)

  const hPaused = loadServices({
    files: {
      [tasksPath]: JSON.stringify([
        {
          id: 'r1',
          room_url: 'https://live.douyin.com/1',
          monitor_enabled: false,
          notify_enabled: false,
        },
      ]),
    },
    fetchImpl: async () => jsonResponse(relayPayload()),
  })
  assert.equal(await new hPaused.VideoRecorderService().autoStartIfConfigured(), false)
  assert.equal(hPaused.spawnedExecutables.length, 0)

  let startCalled = false
  const hEnabled = loadServices({
    files: {
      [tasksPath]: JSON.stringify([
        {
          id: 'r1',
          room_url: 'https://live.douyin.com/1',
          monitor_enabled: false,
          notify_enabled: true,
        },
      ]),
    },
    fetchImpl: async url => {
      if (url.endsWith('/api/status')) {
        startCalled = true
        return jsonResponse(relayPayload())
      }
      return jsonResponse(recorderSnapshot())
    },
  })
  assert.equal(await new hEnabled.VideoRecorderService().autoStartIfConfigured(), true)
  assert.equal(startCalled, true)
})

test('stopAll fails if active_recordings remain and notifyEvents resets event seq when backend instance_id changes', async () => {
  let instanceId = 'inst-1'
  let events = [
    {
      seq: 20,
      time: 100,
      kind: 'recording_error',
      title: '旧实例告警',
      message: 'first',
      room_id: 'r1',
      asset_id: '',
    },
  ]
  const h = loadServices({
    fetchImpl: async url => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/stop-all')) {
        return jsonResponse({
          ok: false,
          active_recordings: 1,
          remaining_task_ids: ['r1'],
          error: '仍有 1 个录制任务未能及时停止。',
          snapshot: recorderSnapshot({ instance_id: instanceId, active_recordings: 1 }),
        })
      }
      return jsonResponse(recorderSnapshot({ instance_id: instanceId, events }))
    },
  })

  const recorder = new h.VideoRecorderService()
  await recorder.status(false)
  assert.equal(h.notifications.length, 1)

  // Backend restarted with new instance_id and fresh event seq=1
  instanceId = 'inst-2'
  events = [
    {
      seq: 1,
      time: 200,
      kind: 'recording_error',
      title: '重启后新告警',
      message: 'second',
      room_id: 'r2',
      asset_id: '',
    },
  ]
  await recorder.status(false)
  assert.equal(h.notifications.length, 2)
  assert.equal(h.notifications[1].title, '重启后新告警')

  const stopFail = await recorder.stopAll()
  assert.equal(stopFail.ok, false)
  assert.match(stopFail.error ?? '', /仍有 1 个/)
})

test('stopAll({ pauseMonitors }), controlTask, updateTask, and index_only deleteAsset forward full contracts', async () => {
  const requests = []
  const h = loadServices({
    fetchImpl: async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : null
      requests.push({ url, body })
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/stop-all')) {
        return jsonResponse({
          ok: true,
          stopped: true,
          active_recordings: 0,
          remaining_task_ids: [],
          settings_saved: true,
          paused_monitors: Boolean(body?.pause_monitors),
          auto_record_remaining: body?.pause_monitors ? 0 : 2,
          warning: '磁盘配置保留内存态',
          snapshot: recorderSnapshot(),
        })
      }
      if (url.endsWith('/api/recorder/tasks/control')) {
        return jsonResponse({
          ...recorderSnapshot(),
          action_status: 'probing',
          action_message: '该房间正在巡检解析中，请稍后再试。',
        })
      }
      if (url.endsWith('/api/recorder/tasks/update')) {
        return jsonResponse({
          ...recorderSnapshot(),
          settings_saved: false,
          warning: '写入房间配置失败',
        })
      }
      if (url.endsWith('/api/recorder/assets/delete')) {
        return jsonResponse({ ok: true, id: body?.id, file_paths: [] })
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()
  const stoppedRes = await recorder.stopAll({ pauseMonitors: true })
  assert.equal(stoppedRes.ok, true)
  assert.equal(stoppedRes.stopped, true)
  assert.equal(stoppedRes.settingsSaved, true)
  assert.equal(stoppedRes.autoRecordRemaining, 0)
  assert.equal(stoppedRes.warning, '磁盘配置保留内存态')
  const stopReq = requests.find(r => r.url.endsWith('/api/recorder/stop-all'))
  assert.equal(stopReq?.body?.pause_monitors, true)

  const ctrlRes = await recorder.controlTask('r1', 'start')
  assert.equal(ctrlRes.actionStatus, 'probing')
  assert.match(ctrlRes.actionMessage ?? '', /巡检解析中/)

  const updRes = await recorder.updateTask('r1', { monitor_enabled: false })
  assert.equal(updRes.settingsSaved, false)
  assert.equal(updRes.warning, '写入房间配置失败')

  const delIndexRes = await recorder.deleteAsset('a1', false)
  assert.equal(delIndexRes.ok, true)
  assert.equal(h.trashed.length, 0)
  const delReq = requests.find(r => r.url.endsWith('/api/recorder/assets/delete'))
  assert.deepEqual(delReq?.body, { id: 'a1', mode: 'index_only' })
})

test('deleteAsset retries commit on index_save_failed and exposes commitPending when retry also fails', async () => {
  const actions = []
  let commitAttempts = 0
  const filePath = path.join(root, 'virtual-delete-target.ts')
  const h = loadServices({
    existsPaths: [filePath],
    fetchImpl: async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : null
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/assets/delete')) {
        actions.push(body)
        if (body?.phase === 'prepare') {
          return jsonResponse({
            ok: true,
            id: body.id,
            lease_id: 'lease-r4',
            file_paths: [filePath],
          })
        }
        if (body?.phase === 'renew') {
          return jsonResponse({ ok: true, id: body.id, lease_id: body.lease_id })
        }
        if (body?.phase === 'commit') {
          commitAttempts += 1
          if (commitAttempts === 1) {
            return jsonResponse(
              {
                error: '保存素材索引失败，可稍后重试提交：ENOSPC',
                error_code: 'index_save_failed',
                retryable: true,
              },
              false,
              500,
            )
          }
          if (commitAttempts === 2) {
            return jsonResponse({ ok: true, id: body.id, file_paths: [filePath] })
          }
          return jsonResponse(
            {
              error: '保存素材索引失败，可稍后重试提交：ENOSPC',
              error_code: 'index_save_failed',
              retryable: true,
            },
            false,
            500,
          )
        }
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()
  const okAfterRetry = await recorder.deleteAsset('a_retry', true)
  assert.equal(okAfterRetry.ok, true)
  assert.equal(commitAttempts, 2)

  commitAttempts = 2
  const pendingRes = await recorder.deleteAsset('a_pending', true)
  assert.equal(pendingRes.ok, false)
  assert.equal(pendingRes.commitPending, true)
  assert.equal(pendingRes.leaseId, 'lease-r4')
  assert.deepEqual(Array.from(pendingRes.trashedPaths ?? []), [filePath])
  assert.match(pendingRes.error ?? '', /索引提交失败/)
  assert.ok(actions.some(a => a?.phase === 'prepare'))
  assert.ok(actions.some(a => a?.phase === 'trashing'))
  assert.ok(actions.some(a => a?.phase === 'commit'))

  // Lease renewal failure halts remaining shell.trashItem calls, and retryDeleteCommit submits commit payload
  const multiA = path.join(root, 'virtual-multi-a.ts')
  const multiB = path.join(root, 'virtual-multi-b.srt')
  const haltActions = []
  const trashedOrder = []
  const hHalt = loadServices({
    existsPaths: [multiA, multiB],
    trashImpl: async target => {
      trashedOrder.push(target)
      if (target === multiA) {
        await new Promise(resolve => setTimeout(resolve, 40))
      }
    },
    fetchImpl: async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : null
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/assets/delete')) {
        haltActions.push(body)
        if (body?.phase === 'prepare') {
          return jsonResponse({
            ok: true,
            id: body.id,
            lease_id: 'lease-halt',
            file_paths: [multiA, multiB],
          })
        }
        if (body?.phase === 'trashing') {
          return jsonResponse({ ok: true, id: body.id, lease_id: body.lease_id, state: 'trashing' })
        }
        if (body?.phase === 'renew') {
          return jsonResponse({ error: '租约过期', error_code: 'lease_expired' }, false, 409)
        }
        if (body?.phase === 'commit') {
          return jsonResponse(
            { error: '索引保存失败', error_code: 'index_save_failed' },
            false,
            500,
          )
        }
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const haltRecorder = new hHalt.VideoRecorderService()
  haltRecorder.deleteRenewIntervalMs = 10
  const haltRes = await haltRecorder.deleteAsset('a_halt', true)
  assert.equal(haltRes.ok, false)
  assert.deepEqual(trashedOrder, [multiA])
  assert.equal(
    haltActions.some(a => a?.phase === 'trashing'),
    true,
  )
  assert.equal(
    haltActions.some(a => a?.phase === 'renew'),
    true,
  )
  assert.match(haltRes.failedFiles?.[0]?.error ?? '', /租约已失效/)

  // retryDeleteCommit posts explicit commit request
  const retryBodies = []
  const hRetryIpc = loadServices({
    fetchImpl: async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : null
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/assets/delete')) {
        retryBodies.push(body)
        return jsonResponse({ ok: true, id: body?.id })
      }
      return jsonResponse(recorderSnapshot())
    },
  })
  const retryRes = await new hRetryIpc.VideoRecorderService().retryDeleteCommit({
    id: 'a_pending',
    leaseId: 'lease-r5',
    trashedPaths: [filePath],
    failedPaths: [],
  })
  assert.equal(retryRes.ok, true)
  assert.deepEqual(retryBodies[0], {
    id: 'a_pending',
    phase: 'commit',
    mode: 'record_only',
    lease_id: 'lease-r5',
    trashed_paths: [filePath],
    failed_paths: [],
  })
})

test('listAssets translates date_range into created_after query parameter', async () => {
  const urls = []
  const h = loadServices({
    fetchImpl: async url => {
      urls.push(url)
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      return jsonResponse({ ok: true, assets: [], all_tags: [], all_platforms: [] })
    },
  })

  const recorder = new h.VideoRecorderService()
  await recorder.listAssets({ date_range: '7d', sort: 'container_asc' })
  const assetUrl = urls.find(u => u.includes('/api/recorder/assets?'))
  assert.ok(assetUrl)
  const parsed = new URL(assetUrl)
  const createdAfter = Number(parsed.searchParams.get('created_after'))
  assert.equal(Number.isFinite(createdAfter) && createdAfter > 0, true)
  assert.equal(parsed.searchParams.get('sort'), 'container_asc')
})

test('deleteAsset reports recycleUnavailable when Windows trash rejects oversized files, and permanent delete removes them', async () => {
  const videoFile = 'D:\\recordings\\huge-live.mp4'
  const deletePayloads = []
  const h = loadServices({
    existsPaths: [videoFile],
    trashImpl: async () => {
      throw new Error('Operation was aborted')
    },
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/assets/delete')) {
        const body = JSON.parse(options.body || '{}')
        deletePayloads.push(body)
        if (body.phase === 'prepare') {
          return jsonResponse({
            ok: true,
            id: 'asset-huge',
            lease_id: 'lease-huge',
            file_paths: [videoFile],
          })
        }
        if (body.phase === 'abort') {
          return jsonResponse({ ok: true, id: 'asset-huge', aborted: true })
        }
        if (body.phase === 'trashing' || body.phase === 'renew') {
          return jsonResponse({ ok: true, id: 'asset-huge', lease_id: 'lease-huge' })
        }
        if (body.phase === 'commit') {
          return jsonResponse({ ok: true, id: 'asset-huge' })
        }
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()
  const blocked = await recorder.deleteAsset('asset-huge', true)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.recycleUnavailable, true)
  assert.match(blocked.error ?? '', /回收站无法接收/)
  assert.equal(h.trashed.length, 0)
  assert.equal(h.removed.length, 0)
  assert.equal(deletePayloads.at(-1)?.phase, 'abort')

  const permanent = await recorder.deleteAsset('asset-huge', true, true)
  assert.equal(permanent.ok, true)
  assert.deepEqual(JSON.parse(JSON.stringify(h.removed)), [videoFile])
  assert.equal(h.trashed.length, 0)
  assert.equal(deletePayloads.at(-1)?.phase, 'commit')
})

test('deleteSubfolder reports recycleUnavailable for Windows trash abort and permanently removes on retry', async () => {
  const folder = 'D:\\recordings\\AnchorHuge'
  let failTrash = true
  const deletePayloads = []
  const h = loadServices({
    existsPaths: [folder],
    trashImpl: async () => {
      if (failTrash) throw new Error('Failed to perform delete operation')
    },
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/folders/delete')) {
        const body = JSON.parse(options.body || '{}')
        deletePayloads.push(body)
        if (body.dry_run) {
          return jsonResponse({ ok: true, folder_path: folder, affected_count: 4 })
        }
        return jsonResponse({ ok: true, folder_path: folder, removed_assets: 4, directories: [] })
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()
  const blocked = await recorder.deleteSubfolder(folder)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.recycleUnavailable, true)
  assert.equal(
    deletePayloads.some(p => p.dry_run === false),
    false,
  )

  failTrash = false
  const permanent = await recorder.deleteSubfolder(folder, true)
  assert.equal(permanent.ok, true)
  assert.deepEqual(JSON.parse(JSON.stringify(h.removed)), [folder])
  assert.equal(deletePayloads.at(-1)?.dry_run, false)
})

test('remuxAssets posts batch remux payload, maps camelCase response fields, and falls back cleanly on errors', async () => {
  const requests = []
  let mode = 'ok'
  const h = loadServices({
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/status')) return jsonResponse(relayPayload())
      if (url.endsWith('/api/recorder/assets/remux-batch')) {
        requests.push({
          url,
          method: options.method,
          body: JSON.parse(options.body || '{}'),
        })
        if (mode === 'error') {
          return jsonResponse({ error: 'FFmpeg 队列繁忙' }, false, 503)
        }
        return jsonResponse({
          ok: true,
          queued_ids: ['a1', 'a2'],
          already_queued_ids: ['a3'],
          skipped: [{ id: 'a4', reason: 'already_mp4' }],
        })
      }
      return jsonResponse(recorderSnapshot())
    },
  })

  const recorder = new h.VideoRecorderService()
  const okRes = await recorder.remuxAssets({
    ids: ['a1', 'a2', 'a3', 'a4'],
    reencode_h264: false,
    delete_raw: true,
  })
  assert.equal(okRes.ok, true)
  assert.deepEqual(JSON.parse(JSON.stringify(okRes.queuedIds)), ['a1', 'a2'])
  assert.deepEqual(JSON.parse(JSON.stringify(okRes.alreadyQueuedIds)), ['a3'])
  assert.deepEqual(JSON.parse(JSON.stringify(okRes.skipped)), [{ id: 'a4', reason: 'already_mp4' }])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'POST')
  assert.deepEqual(requests[0].body, {
    ids: ['a1', 'a2', 'a3', 'a4'],
    reencode_h264: false,
    delete_raw: true,
  })

  mode = 'error'
  const errRes = await recorder.remuxAssets({ ids: ['a1'] })
  assert.equal(errRes.ok, false)
  assert.deepEqual(JSON.parse(JSON.stringify(errRes.queuedIds)), [])
  assert.deepEqual(JSON.parse(JSON.stringify(errRes.alreadyQueuedIds)), [])
  assert.deepEqual(JSON.parse(JSON.stringify(errRes.skipped)), [])
  assert.match(errRes.error ?? '', /FFmpeg 队列繁忙/)

  h.relayService.start = async () => ({
    supported: true,
    serviceRunning: false,
    resourceReady: true,
    panelUrl: 'http://127.0.0.1:5000/',
    state: 'stopped',
    error: '后台服务未启动',
  })
  const stoppedRes = await recorder.remuxAssets({ ids: ['a1'] })
  assert.equal(stoppedRes.ok, false)
  assert.deepEqual(JSON.parse(JSON.stringify(stoppedRes.queuedIds)), [])
  assert.deepEqual(JSON.parse(JSON.stringify(stoppedRes.alreadyQueuedIds)), [])
  assert.deepEqual(JSON.parse(JSON.stringify(stoppedRes.skipped)), [])
  assert.equal(stoppedRes.error, '后台服务未启动')
})
