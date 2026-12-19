import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const root = path.resolve(import.meta.dirname, '..')
const serviceFile = path.join(root, 'electron/main/services/VideoRelayService.ts')

function payload() {
  return {
    service_id: 'oba-video-relay',
    protocol_version: 1,
    settings: {
      room_url: '',
      quality: 'auto',
      output_mode: 'auto',
      listen_host: '127.0.0.1',
      port: 5000,
      cookie: '',
      upstream_proxy: '',
      chunk_size: 1024,
      transcode_preset: 'veryfast',
    },
    result: null,
    active_clients: 0,
    stream_enabled: false,
    stream_generation: 0,
    source_version: 0,
    uptime_seconds: 0,
    obs_url: '',
    lan_urls: [],
    logs: [],
  }
}

function response(body = payload(), ok = true, status = 200) {
  return { ok, status, json: async () => body }
}

function refused() {
  return Promise.reject(
    new TypeError('fetch failed', {
      cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    }),
  )
}

function deferred() {
  let resolve
  const promise = new Promise(nextResolve => {
    resolve = nextResolve
  })
  return { promise, resolve }
}

function harness({
  fetchImpl = async () => response(),
  shellImpl = async () => {},
  sourceText,
  platform = 'win32',
} = {}) {
  const children = []
  const timers = []
  const spawnedExecutables = []
  let spawned = false
  const processMock = {
    ...process,
    platform,
    resourcesPath: 'resources',
    env: {},
    default: null,
    kill(pid, signal) {
      const owned = children.find(child => child.pid === Math.abs(pid))
      if (owned) {
        owned.killed = true
        owned.signalCode = signal ?? 'SIGTERM'
        owned.emit('exit')
      }
      return true
    },
  }
  processMock.default = processMock
  const spawn = executable => {
    spawnedExecutables.push(executable)
    if (executable === 'taskkill') {
      const owned = children.at(-1)
      if (owned) {
        owned.killed = true
        owned.exitCode = 0
        owned.emit('exit')
      }
      return new EventEmitter()
    }
    spawned = true
    const child = new EventEmitter()
    Object.assign(child, {
      exitCode: null,
      signalCode: null,
      killed: false,
      pid: children.length + 100,
      kill(signal) {
        child.killed = true
        child.signalCode = signal ?? 'SIGTERM'
        child.emit('exit')
      },
    })
    children.push(child)
    return child
  }
  const files = {}
  const fsMock = {
    existsSync: target => {
      const name = path.basename(String(target))
      return target in files || name === 'video-box.exe' || name === 'video-box'
    },
    mkdirSync() {},
    readFileSync: target => {
      if (!(target in files)) throw new Error('ENOENT')
      return files[target]
    },
    writeFileSync: (target, content) => {
      files[target] = content
    },
  }
  const electron = {
    app: { isPackaged: false, getPath: () => 'profile', getAppPath: () => root },
    shell: { openExternal: shellImpl },
  }
  const source =
    ts.transpileModule(sourceText ?? fs.readFileSync(serviceFile, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ESNext,
        esModuleInterop: true,
      },
      fileName: serviceFile,
    }).outputText +
    '\nif (!module.exports.VideoRelayService) module.exports.VideoRelayService = VideoRelayService;'
  const module = { exports: {} }
  const require = specifier => {
    if (specifier === 'node:child_process') return { spawn }
    if (specifier === 'node:fs') return { default: fsMock, ...fsMock }
    if (specifier === 'node:path') return { default: path, ...path }
    if (specifier === 'node:process') return processMock
    if (specifier === 'electron') return electron
    if (specifier === 'shared/electron-api') return {}
    throw new Error(`unexpected import: ${specifier}`)
  }
  const context = {
    module,
    exports: module.exports,
    require,
    AbortController,
    DOMException,
    fetch: (...args) => fetchImpl(...args, { spawned }),
    setTimeout(callback, delay) {
      timers.push(delay)
      return globalThis.setTimeout(callback, delay)
    },
    clearTimeout: globalThis.clearTimeout,
    console,
  }
  vm.runInNewContext(source, context, { filename: serviceFile })
  return {
    Service: module.exports.VideoRelayService,
    sidecarExecutableName: module.exports.sidecarExecutableName,
    isRelayPlatformSupported: module.exports.isRelayPlatformSupported,
    children,
    timers,
    files,
    spawnedExecutables,
    get spawned() {
      return spawned
    },
  }
}

test('concurrent starts spawn once and an old exit cannot clear the new child', async () => {
  const h = harness({
    fetchImpl: async (_url, _options, state) => (state.spawned ? response() : refused()),
  })
  const service = new h.Service()
  service.sleep = async () => {}
  const [first, second] = await Promise.all([service.start(), service.start()])
  assert.equal(first.state, 'running')
  assert.equal(second.state, 'running')
  assert.equal(h.children.length, 1)
  const oldChild = h.children[0]
  const newChild = new EventEmitter()
  Object.assign(newChild, { exitCode: null, signalCode: null, killed: false, pid: 999 })
  service.child = newChild
  oldChild.emit('exit')
  assert.equal(service.child, newChild)
})

test('starts queued behind a stop reserve one shared launch', async () => {
  const stop = deferred()
  const h = harness({
    fetchImpl: async (_url, _options, state) => (state.spawned ? response() : refused()),
  })
  const service = new h.Service()
  service.sleep = async () => {}
  service.stopPromise = stop.promise
  const first = service.start()
  const second = service.start()
  stop.resolve({ ok: true })
  await Promise.all([first, second])
  assert.equal(h.children.length, 1)
})

test('an unknown status never replaces a live owned child', async () => {
  const unavailable = async () => Promise.reject(new Error('temporary transport failure'))
  const h = harness({ fetchImpl: unavailable })
  const owned = new EventEmitter()
  Object.assign(owned, { exitCode: null, signalCode: null, killed: false, pid: 777 })
  h.children.push(owned)
  const service = new h.Service()
  service.child = owned
  const result = await service.start()
  assert.equal(result.state, 'unknown')
  assert.equal(h.spawned, false)
  assert.equal(service.child, owned)
  await service.cleanup()
  assert.equal(service.child, null)

  const stillLive = new EventEmitter()
  Object.assign(stillLive, { exitCode: null, signalCode: null, killed: false, pid: 778 })
  const retry = new h.Service()
  retry.child = stillLive
  await retry.start()
  assert.equal(h.spawned, false)
  assert.equal(retry.child, stillLive)
})

test('shutdown of an owned process works after a refused status and permits a restart', async () => {
  const h = harness({
    fetchImpl: async (_url, _options, state) => (state.spawned ? response() : refused()),
  })
  const owned = new EventEmitter()
  Object.assign(owned, { exitCode: null, signalCode: null, killed: false, pid: 779 })
  h.children.push(owned)
  const service = new h.Service()
  service.child = owned
  assert.equal((await service.shutdown()).ok, true)
  assert.equal(service.child, null)
  service.sleep = async () => {}
  assert.equal((await service.start()).state, 'running')
})

test('cleanup kills an owned child without posting shutdown to a foreign listener', async () => {
  let posts = 0
  const foreign = payload()
  foreign.settings = []
  const h = harness({
    fetchImpl: async (_url, options) => {
      if (options?.method === 'POST') posts++
      return response(foreign)
    },
  })
  const owned = new EventEmitter()
  Object.assign(owned, { exitCode: null, signalCode: null, killed: false, pid: 780 })
  h.children.push(owned)
  const service = new h.Service()
  service.child = owned
  await service.cleanup()
  assert.equal(posts, 0)
  assert.equal(service.child, null)
})

test('automatic cleanup never posts shutdown to a valid service sharing the relay port', async () => {
  let posts = 0
  const h = harness({
    fetchImpl: async (_url, options) => {
      if (options?.method === 'POST') posts++
      return response()
    },
  })
  const owned = new EventEmitter()
  Object.assign(owned, { exitCode: null, signalCode: null, killed: false, pid: 781 })
  h.children.push(owned)
  const service = new h.Service()
  service.child = owned
  await service.cleanup()
  assert.equal(posts, 0)
  assert.equal(service.child, null)

  const adopted = new h.Service()
  await adopted.cleanup()
  assert.equal(posts, 0)
  assert.equal(h.spawned, false)
})

test('shutdown cancels an in-flight start before it can leave an owned child behind', async () => {
  const h = harness({ fetchImpl: async () => refused() })
  const service = new h.Service()
  let releaseSleep
  service.sleep = () =>
    new Promise(resolve => {
      releaseSleep = resolve
    })
  const starting = service.start()
  await new Promise(resolve => setImmediate(resolve))
  const stopping = service.shutdown()
  releaseSleep()
  await starting
  await stopping
  assert.equal(service.child, null)
})

test('cleanup waits for an initial status request and prevents its late response from spawning', async () => {
  const initial = deferred()
  const h = harness({ fetchImpl: async () => initial.promise })
  const service = new h.Service()
  const starting = service.start()
  await new Promise(resolve => setImmediate(resolve))
  const cleaning = service.cleanup()
  initial.resolve(response())
  await Promise.all([starting, cleaning])
  assert.equal(h.children.length, 0)
  assert.equal(service.child, null)
})

test('invalid JSON is identified before settings can post a Cookie', async () => {
  let posts = 0
  const h = harness({
    fetchImpl: async (_url, options) => {
      if (options?.method === 'POST') posts++
      return response({ another_application: true })
    },
  })
  const result = await new h.Service().updateSettings({ cookie: 'secret', resolve: true })
  assert.equal(result.errorCode, 'invalid-service')
  assert.equal(posts, 0)
})

test('a spoofed relay identity with malformed settings cannot receive a Cookie', async () => {
  let posts = 0
  const fake = payload()
  fake.settings = []
  const h = harness({
    fetchImpl: async (_url, options) => {
      if (options?.method === 'POST') posts++
      return response(fake)
    },
  })
  const result = await new h.Service().updateSettings({ cookie: 'secret', resolve: true })
  assert.equal(result.errorCode, 'invalid-service')
  assert.equal(posts, 0)
})

test('cleanup terminates an owned child promptly without a 1 second idle stall', async () => {
  const h = harness({ fetchImpl: async () => refused() })
  const owned = new EventEmitter()
  Object.assign(owned, { exitCode: null, signalCode: null, killed: false, pid: 782 })
  h.children.push(owned)
  const service = new h.Service()
  service.child = owned
  const started = Date.now()
  await service.cleanup()
  assert.equal(service.child, null)
  assert.ok(Date.now() - started < 300, 'cleanup should not wait 1000ms before terminating')
})

test('a refused idle status is a normal stopped state without a raw error', async () => {
  const h = harness({ fetchImpl: async () => refused() })
  const result = await new h.Service().status()
  assert.equal(result.state, 'stopped')
  assert.equal(result.errorCode, 'refused')
  assert.equal(result.error, undefined)
})

test('operation timeout preserves the last valid snapshot', async () => {
  let calls = 0
  const h = harness({
    fetchImpl: async () => {
      calls++
      if (calls <= 2) return response()
      throw new DOMException('', 'AbortError')
    },
  })
  const service = new h.Service()
  await service.status()
  service.start = async () => service.status()
  const timedOut = await service.control('start')
  assert.equal(timedOut.state, 'unknown')
  assert.equal(timedOut.serviceRunning, true)
  assert.ok(timedOut.data)
})

test('forced resolve posts the control action with a 45 second timeout', async () => {
  let resolveRequest
  const h = harness({
    fetchImpl: async (url, options) => {
      resolveRequest = { url, options }
      return response()
    },
  })
  await new h.Service().status(true)
  assert.equal(resolveRequest.url, 'http://127.0.0.1:5000/api/control')
  assert.equal(resolveRequest.options.method, 'POST')
  assert.equal(resolveRequest.options.body, JSON.stringify({ action: 'resolve' }))
  assert.ok(h.timers.includes(45000))
})

test('open panel reports shell failures instead of reporting success', async () => {
  const h = harness({
    shellImpl: async () => {
      throw new Error('browser unavailable')
    },
  })
  const result = await new h.Service().openPanel()
  assert.equal(result.ok, false)
  assert.equal(result.error, 'browser unavailable')
})

test('setPort validates bounds, stops only owned child, and persists config', async () => {
  const urls = []
  const h = harness({
    fetchImpl: async url => {
      urls.push(url)
      return refused()
    },
  })
  const service = new h.Service()
  const bad = await service.setPort(80)
  assert.equal(bad.errorCode, 'operation')

  const owned = new EventEmitter()
  Object.assign(owned, { exitCode: null, signalCode: null, killed: false, pid: 888 })
  h.children.push(owned)
  service.child = owned

  const switched = await service.setPort(5055)
  assert.equal(switched.port, 5055)
  assert.equal(switched.panelUrl, 'http://127.0.0.1:5055/')
  assert.equal(service.child, null)
  const iniEntry = Object.entries(h.files).find(([file]) => file.endsWith('local_proxy.ini'))
  assert.ok(iniEntry?.[1].includes('port = 5055'))
  assert.ok(urls.some(u => u.startsWith('http://127.0.0.1:5055/')))
})

test('setPort refuses port switch when recordings or post-processes are active without killing child', async () => {
  const activePayload = payload()
  activePayload.active_recordings = 1
  const h = harness({
    fetchImpl: async () => response(activePayload),
  })
  const owned = new EventEmitter()
  Object.assign(owned, { exitCode: null, signalCode: null, killed: false, pid: 991 })
  h.children.push(owned)
  const service = new h.Service()
  service.child = owned

  const blockedRec = await service.setPort(5066)
  assert.equal(blockedRec.errorCode, 'operation')
  assert.match(blockedRec.error ?? '', /录制或转码任务正在进行/)
  assert.equal(service.child, owned)
  assert.equal(owned.killed, false)

  activePayload.active_recordings = 0
  activePayload.active_post_processes = 2
  const blockedPost = await service.setPort(5066)
  assert.equal(blockedPost.errorCode, 'operation')
  assert.equal(service.child, owned)
})

test('preview checks service identity and maps frame response', async () => {
  const h = harness({
    fetchImpl: async url => {
      if (url.endsWith('/api/preview')) {
        return response({
          ok: true,
          image_data_url: 'data:image/jpeg;base64,TEST',
          width: 480,
          height: 270,
          has_audio: true,
        })
      }
      return response()
    },
  })
  const result = await new h.Service().preview()
  assert.equal(result.ok, true)
  assert.equal(result.imageDataUrl, 'data:image/jpeg;base64,TEST')
  assert.equal(result.width, 480)
  assert.equal(result.hasAudio, true)
})

test('setPort is fail-closed on status timeout and aborts on 409 require_idle without killing child', async () => {
  const hTimeout = harness({
    fetchImpl: async () => {
      throw new DOMException('aborted', 'AbortError')
    },
  })
  const owned1 = new EventEmitter()
  Object.assign(owned1, { exitCode: null, signalCode: null, killed: false, pid: 701 })
  hTimeout.children.push(owned1)
  const svc1 = new hTimeout.Service()
  svc1.child = owned1
  const res1 = await svc1.setPort(5077)
  assert.equal(svc1.child, owned1)
  assert.equal(owned1.killed, false)
  assert.equal(svc1.getPort(), 5000)
  assert.match(res1.error ?? '', /无法确认后台服务当前状态/)

  const shutdownBodies = []
  const hBusy409 = harness({
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/status')) {
        return response({ ...payload(), pid: 702 })
      }
      if (url.endsWith('/api/shutdown')) {
        shutdownBodies.push(JSON.parse(options.body || '{}'))
        return response({ ok: false, error: '当前有录制或后处理任务正在进行' }, false, 409)
      }
      return response()
    },
  })
  const owned2 = new EventEmitter()
  Object.assign(owned2, { exitCode: null, signalCode: null, killed: false, pid: 702 })
  hBusy409.children.push(owned2)
  const svc2 = new hBusy409.Service()
  svc2.child = owned2
  const res2 = await svc2.setPort(5088)
  assert.equal(shutdownBodies.length, 1)
  assert.equal(shutdownBodies[0].require_idle, true)
  assert.equal(owned2.killed, false)
  assert.equal(svc2.getPort(), 5000)
  assert.match(res2.error ?? '', /录制或后处理任务正在进行|HTTP 409/)
})

test('setPort restores monitor heartbeat after sidecar restart and reports pending failure banner when heartbeat stays down', async () => {
  const jsonResp = body => ({
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  })
  let phase = 'before-switch'
  let port = 5000
  const hOk = harness({
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/shutdown')) {
        const owned = hOk.children.at(-1)
        if (owned) {
          owned.exitCode = 0
          owned.emit('exit')
        }
        phase = 'restarted'
        return jsonResp({ ok: true })
      }
      if (url.endsWith('/api/status')) {
        if (phase === 'restarted' && url.includes(':5091/')) {
          return jsonResp({
            ...payload(),
            settings: { ...payload().settings, port: 5091 },
            pid: 801,
          })
        }
        return jsonResp({
          ...payload(),
          settings: { ...payload().settings, port },
          pid: 800,
          monitor_running: true,
          watched_rooms: 1,
        })
      }
      if (url.endsWith('/api/recorder/status')) {
        return jsonResp({ monitor_running: true, monitor_heartbeat_at: 12345 })
      }
      if (url.endsWith('/api/settings')) {
        port = JSON.parse(options.body || '{}').port ?? port
      }
      return jsonResp(payload())
    },
  })
  const svcOk = new hOk.Service()
  const ownedOk = new EventEmitter()
  Object.assign(ownedOk, { exitCode: null, signalCode: null, killed: false, pid: 800 })
  hOk.children.push(ownedOk)
  svcOk.child = ownedOk
  const okRes = await svcOk.setPort(5091)
  assert.equal(okRes.port, 5091)
  assert.equal(okRes.monitorRestored, true)
  assert.equal(okRes.monitorRestorePending, false)

  const hPending = harness({
    fetchImpl: async url => {
      if (url.endsWith('/api/shutdown')) {
        const owned = hPending.children.at(-1)
        if (owned) {
          owned.exitCode = 0
          owned.emit('exit')
        }
        return jsonResp({ ok: true })
      }
      if (url.includes(':5092/') && url.endsWith('/api/recorder/status')) {
        return jsonResp({ monitor_running: false, monitor_heartbeat_at: 0 })
      }
      if (url.includes(':5092/') && url.endsWith('/api/status')) {
        return jsonResp({ ...payload(), settings: { ...payload().settings, port: 5092 }, pid: 803 })
      }
      return jsonResp({
        ...payload(),
        pid: 802,
        monitor_running: true,
        watched_rooms: 1,
      })
    },
  })
  const svcPending = new hPending.Service()
  const ownedPending = new EventEmitter()
  Object.assign(ownedPending, { exitCode: null, signalCode: null, killed: false, pid: 802 })
  hPending.children.push(ownedPending)
  svcPending.child = ownedPending
  const pendingRes = await svcPending.setPort(5092)
  assert.equal(pendingRes.port, 5092)
  assert.equal(pendingRes.monitorRestored, false)
  assert.equal(pendingRes.monitorRestorePending, true)
  assert.match(pendingRes.monitorRestoreError ?? '', /恢复自动巡检/)
})

test('relay platform helpers accept Windows, macOS, and Linux executable names', () => {
  const h = harness()
  assert.equal(h.isRelayPlatformSupported('win32'), true)
  assert.equal(h.isRelayPlatformSupported('darwin'), true)
  assert.equal(h.isRelayPlatformSupported('linux'), true)
  assert.equal(h.isRelayPlatformSupported('aix'), false)
  assert.equal(h.sidecarExecutableName('win32'), 'video-box.exe')
  assert.equal(h.sidecarExecutableName('darwin'), 'video-box')
  assert.equal(h.sidecarExecutableName('linux'), 'video-box')
})

test('macOS and Linux hosts can start the sidecar when the platform runtime is present', async () => {
  for (const platform of ['darwin', 'linux']) {
    const h = harness({
      platform,
      fetchImpl: async (_url, _options, state) => (state.spawned ? response() : refused()),
    })
    const service = new h.Service()
    service.sleep = async () => {}
    const status = await service.status()
    assert.equal(status.supported, true)
    assert.notEqual(status.error, '转播功能当前仅支持 Windows。')
    const started = await service.start()
    assert.equal(started.state, 'running')
    assert.equal(h.spawned, true)
    assert.equal(path.basename(h.spawnedExecutables[0]), 'video-box')
    await service.cleanup()
    assert.equal(service.child, null)
  }
})

test('Windows hosts still launch video-box.exe', async () => {
  const h = harness({
    platform: 'win32',
    fetchImpl: async (_url, _options, state) => (state.spawned ? response() : refused()),
  })
  const service = new h.Service()
  service.sleep = async () => {}
  const started = await service.start()
  assert.equal(started.state, 'running')
  assert.equal(path.basename(h.spawnedExecutables[0]), 'video-box.exe')
})
