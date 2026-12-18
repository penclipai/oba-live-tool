import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { detectRelayPlatform } from '../src/pages/Relay/platformMatcher.ts'
import {
  deriveRelayViewModel,
  formatOutputModeLabel,
  formatThroughput,
} from '../src/pages/Relay/relayModel.ts'
import {
  panelOpenError,
  RelayUiState,
  relayOfflineMessage,
  relayStatusLabel,
} from '../src/pages/Relay/relayUiState.ts'
import {
  buildRelayRoomLabel,
  formatRelayHistoryDisplayName,
  isGenericRelayLabel,
  resolveNextHistoryLabel,
} from '../src/utils/relayHistoryLabel.ts'

const repoRoot = path.resolve(import.meta.dirname, '..')

function deferred() {
  let resolve
  const promise = new Promise(nextResolve => {
    resolve = nextResolve
  })
  return { promise, resolve }
}

function makeStatus(settings) {
  return {
    supported: true,
    serviceRunning: true,
    resourceReady: true,
    panelUrl: 'http://127.0.0.1:5000/',
    state: 'running',
    data: {
      service_id: 'oba-video-relay',
      protocol_version: 1,
      settings,
      result: null,
      active_clients: 0,
      stream_enabled: false,
      stream_generation: 0,
      source_version: 0,
      uptime_seconds: 0,
      obs_url: 'http://127.0.0.1:5000/live',
      lan_urls: [],
      logs: [],
    },
  }
}

function createRelayHarness(invoke) {
  const state = []
  const refs = []
  const effects = []
  const intervals = []
  let hookIndex = 0
  let initialRender = true
  const element = (type, props, key) => ({ type, key, props: props ?? {} })
  const react = {
    useState(initial) {
      const index = hookIndex++
      if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
      return [
        state[index],
        value => (state[index] = typeof value === 'function' ? value(state[index]) : value),
      ]
    },
    useRef(initial) {
      const index = hookIndex++
      if (!(index in refs)) refs[index] = { current: initial }
      return refs[index]
    },
    useCallback(callback) {
      hookIndex++
      return callback
    },
    useMemo(factory) {
      hookIndex++
      return factory()
    },
    useId() {
      hookIndex++
      return 'relay-test-id'
    },
    useEffect(effect) {
      hookIndex++
      if (initialRender) effects.push(effect)
    },
  }
  const iconStub = new Proxy({}, { get: () => () => null })
  const componentStub = new Proxy({}, { get: () => 'stub' })
  const createZustandStub = initializer => {
    if (!initializer) return createZustandStub
    const listeners = new Set()
    let storeState
    const set = partial => {
      const next = typeof partial === 'function' ? partial(storeState) : partial
      storeState = { ...storeState, ...next }
      for (const listener of listeners) listener(storeState)
    }
    const get = () => storeState
    storeState = initializer(set, get)
    const useStore = selector => (selector ? selector(storeState) : storeState)
    useStore.getState = get
    useStore.subscribe = listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    return useStore
  }
  const moduleCache = new Map()
  const loadTypeScript = fileName => {
    if (moduleCache.has(fileName)) return moduleCache.get(fileName).exports
    const source = fs.readFileSync(fileName, 'utf8')
    const output = ts.transpileModule(source, {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ESNext,
      },
      fileName,
    }).outputText
    const module = { exports: {} }
    moduleCache.set(fileName, module)
    const localRequire = specifier => {
      if (specifier === 'react') return react
      if (specifier === 'react/jsx-runtime')
        return { jsx: element, jsxs: element, Fragment: 'fragment' }
      if (specifier === 'lucide-react') return iconStub
      if (specifier === 'zustand') return { create: createZustandStub }
      if (specifier === 'zustand/middleware') return { persist: config => config }
      if (specifier === '@/utils/storage')
        return { STORAGE_KEYS: { RELAY_HISTORY: 'relay-history' } }
      if (specifier === 'react-router') return { useLocation: () => ({ state: null }) }
      if (specifier === 'shared/ipcChannels') {
        return {
          IPC_CHANNELS: {
            tasks: {
              relay: {
                status: 'status',
                updateSettings: 'updateSettings',
                control: 'control',
                shutdown: 'shutdown',
                openPanel: 'openPanel',
                preview: 'preview',
                setPort: 'setPort',
              },
              recorder: {
                addTasks: 'recorderAddTasks',
              },
            },
          },
        }
      }
      if (specifier === '@/hooks/useToast')
        return { useToast: () => ({ toast: { error() {}, success() {} } }) }
      if (specifier === '@/hooks/useAccounts')
        return {
          useAccounts: selector => selector({ accounts: [{ id: 'default', name: '默认账号' }] }),
        }
      if (specifier === '@/hooks/useRelayStore')
        return loadTypeScript(path.join(repoRoot, 'src/hooks/useRelayStore.ts'))
      if (specifier === '@/hooks/useRelayHistory') {
        return loadTypeScript(path.join(repoRoot, 'src/hooks/useRelayHistory.ts'))
      }
      if (specifier === '@/lib/utils')
        return { cn: (...values) => values.filter(Boolean).join(' ') }
      if (specifier.startsWith('@/components/')) return componentStub
      if (specifier === './relayUiState')
        return loadTypeScript(path.join(repoRoot, 'src/pages/Relay/relayUiState.ts'))
      if (specifier === './platformMatcher')
        return loadTypeScript(path.join(repoRoot, 'src/pages/Relay/platformMatcher.ts'))
      if (specifier === '@/utils/relayPlatform' || specifier === './relayPlatform')
        return loadTypeScript(path.join(repoRoot, 'src/utils/relayPlatform.ts'))
      if (specifier === '@/utils/relayHistoryLabel')
        return loadTypeScript(path.join(repoRoot, 'src/utils/relayHistoryLabel.ts'))
      if (specifier === './relayModel')
        return loadTypeScript(path.join(repoRoot, 'src/pages/Relay/relayModel.ts'))
      throw new Error(`Unexpected Relay dependency: ${specifier}`)
    }
    vm.runInNewContext(
      output,
      {
        clearInterval() {},
        clearTimeout() {},
        module,
        exports: module.exports,
        navigator: { clipboard: { writeText: async () => {}, readText: async () => '' } },
        requestAnimationFrame(callback) {
          callback()
        },
        require: localRequire,
        setInterval() {
          return 1
        },
        setTimeout() {
          return 1
        },
        window: {
          clearInterval() {},
          clearTimeout() {},
          ipcRenderer: { invoke },
          setInterval(callback) {
            intervals.push(callback)
            return intervals.length
          },
          setTimeout() {
            return 1
          },
        },
      },
      { filename: fileName },
    )
    return module.exports
  }
  const Relay = loadTypeScript(path.join(repoRoot, 'src/pages/Relay/index.tsx')).default
  const render = () => {
    hookIndex = 0
    const tree = Relay()
    initialRender = false
    return tree
  }
  return {
    find(tree, predicate) {
      if (!tree || typeof tree !== 'object') return null
      if (predicate(tree)) return tree
      const children = tree.props?.children
      for (const child of Array.isArray(children) ? children : [children]) {
        const found = this.find(child, predicate)
        if (found) return found
      }
      return null
    },
    render,
    runEffects() {
      for (const effect of effects) effect()
      effects.length = 0
    },
    runInterval(index = 0) {
      intervals[index]?.()
    },
    history: loadTypeScript(path.join(repoRoot, 'src/hooks/useRelayHistory.ts')).useRelayHistory,
  }
}

test('a form edit prevents an earlier status response from hydrating it', () => {
  const state = new RelayUiState()
  const revisionAtPoll = state.currentFormRevision()

  state.markEdited()

  assert.equal(state.canUpdateForm(revisionAtPoll), false)
})

test('Relay preserves text entered while an initial status poll is in flight', async () => {
  const poll = deferred()
  const harness = createRelayHarness(channel => {
    assert.equal(channel, 'status')
    return poll.promise
  })
  let tree = harness.render()
  harness.runEffects()
  const roomInput = harness.find(tree, node => node.props?.id === 'relay-room-url')
  roomInput.props.onChange({ target: { value: 'https://live.example/new-room' } })
  poll.resolve(
    makeStatus({
      room_url: 'https://live.example/old-room',
      quality: 'OD',
      output_mode: 'auto',
      upstream_proxy: '',
      transcode_preset: 'veryfast',
    }),
  )
  await poll.promise
  await Promise.resolve()

  tree = harness.render()
  assert.equal(
    harness.find(tree, node => node.props?.id === 'relay-room-url').props.value,
    'https://live.example/new-room',
  )
})

test('Relay does not hydrate a poll that starts after unsaved edits', async () => {
  const requests = []
  const harness = createRelayHarness(() => {
    const request = deferred()
    requests.push(request)
    return request.promise
  })
  let tree = harness.render()
  harness.runEffects()
  requests.shift().resolve(
    makeStatus({
      room_url: 'https://live.example/synced-room',
      quality: 'OD',
      output_mode: 'auto',
      upstream_proxy: '',
      transcode_preset: 'veryfast',
    }),
  )
  await Promise.resolve()

  tree = harness.render()
  harness
    .find(tree, node => node.props?.id === 'relay-room-url')
    .props.onChange({
      target: { value: 'https://live.example/unsaved-room' },
    })
  harness.runInterval()
  requests.shift().resolve(
    makeStatus({
      room_url: 'https://live.example/stale-room',
      quality: 'OD',
      output_mode: 'auto',
      upstream_proxy: '',
      transcode_preset: 'veryfast',
    }),
  )
  await Promise.resolve()

  tree = harness.render()
  assert.equal(
    harness.find(tree, node => node.props?.id === 'relay-room-url').props.value,
    'https://live.example/unsaved-room',
  )
})

test('Relay preserves newer room and Cookie edits while saving', async () => {
  const save = deferred()
  const harness = createRelayHarness(channel => {
    if (channel === 'updateSettings') return save.promise
    return new Promise(() => {})
  })
  let tree = harness.render()
  const roomInput = harness.find(tree, node => node.props?.id === 'relay-room-url')
  roomInput.props.onChange({ target: { value: 'https://live.example/initial-room' } })
  tree = harness.render()
  const saveButton = harness.find(
    tree,
    node =>
      typeof node.props?.onClick === 'function' &&
      node.props?.['data-testid'] === 'relay-primary-action',
  )
  const saving = saveButton.props.onClick()
  harness
    .find(tree, node => node.props?.id === 'relay-room-url')
    .props.onChange({
      target: { value: 'https://live.example/newer-room' },
    })
  harness
    .find(tree, node => node.props?.id === 'relay-cookie')
    .props.onChange({
      target: { value: 'newer-cookie' },
    })
  save.resolve(
    makeStatus({
      room_url: 'https://live.example/initial-room',
      quality: 'OD',
      output_mode: 'auto',
      upstream_proxy: '',
      transcode_preset: 'veryfast',
    }),
  )
  await saving

  tree = harness.render()
  assert.equal(
    harness.find(tree, node => node.props?.id === 'relay-room-url').props.value,
    'https://live.example/newer-room',
  )
  assert.equal(
    harness.find(tree, node => node.props?.id === 'relay-cookie').props.value,
    'newer-cookie',
  )
})

test('an edit made while saving is retained after the save response', () => {
  const state = new RelayUiState()
  const revisionAtSave = state.currentFormRevision()
  const save = state.beginAction('save-start')
  assert.ok(save)

  state.markEdited()
  assert.equal(state.canApply(save, true), true)
  assert.equal(state.canUpdateForm(revisionAtSave), false)
  state.endAction('save-start')
})

test('a poll started after an edit cannot hydrate the dirty form', () => {
  const state = new RelayUiState()
  state.markEdited()
  const pollRevision = state.currentFormRevision()

  assert.equal(state.canUpdateForm(pollRevision), false)
})

test('a stale poll cannot overwrite a newer mutation result', () => {
  const state = new RelayUiState()
  const poll = state.beginRequest()
  const stop = state.beginAction('stop')
  assert.ok(stop)

  assert.equal(state.canApply(stop, true), true)
  state.endAction('stop')
  assert.equal(state.canApply(poll), false)
})

test('repeated forced refreshes are rejected synchronously', () => {
  const state = new RelayUiState()
  assert.ok(state.beginAction('resolve'))
  assert.equal(state.beginAction('resolve'), null)
  state.endAction('resolve')
  assert.ok(state.beginAction('resolve'))
})

test('opening the panel shares the action gate with a concurrent save', () => {
  const state = new RelayUiState()
  assert.ok(state.beginAction('save-start'))
  assert.equal(state.beginAction('open-panel'), null)
  state.endAction('save-start')
  assert.ok(state.beginAction('open-panel'))
})

test('unknown service state has a status-pending badge instead of a stopped error', () => {
  assert.equal(relayStatusLabel('unknown', false), '状态待确认')
  assert.match(relayOfflineMessage('unknown'), /状态待确认/)
})

test('open panel reports its IPC failure to the user', () => {
  assert.equal(panelOpenError({ ok: false, error: '浏览器无法打开' }), '浏览器无法打开')
  assert.equal(panelOpenError({ ok: true }), null)
})

test('failed stop responses leave the coordinator ready for a retry', () => {
  const state = new RelayUiState()
  const stop = state.beginAction('stop')
  assert.ok(stop)
  assert.equal(state.canApply(stop, true), true)
  state.endAction('stop')
  assert.equal(state.action, null)
})

test('detectRelayPlatform identifies platform links, direct streams, and invalid formats', () => {
  assert.deepEqual(detectRelayPlatform(''), { kind: 'empty', label: '' })
  assert.deepEqual(detectRelayPlatform('https://live.douyin.com/123456'), {
    kind: 'platform',
    label: '抖音直播',
  })
  assert.deepEqual(detectRelayPlatform('http://127.0.0.1:9000/live.flv?token=1'), {
    kind: 'direct_flv',
    label: 'FLV 直链',
  })
  assert.deepEqual(detectRelayPlatform('https://cdn.example.com/stream.m3u8'), {
    kind: 'direct_hls',
    label: 'HLS 直链',
  })
  assert.deepEqual(detectRelayPlatform('https://unknown.example.com/live'), {
    kind: 'unsupported',
    label: '暂不支持该链接格式',
  })
})

test('deriveRelayViewModel distinguishes awaiting_obs vs streaming, dirty actions, and failures', () => {
  const idleVm = deriveRelayViewModel(null, { loadingAction: null, formDirty: false })
  assert.equal(idleVm.phase, 'idle')
  assert.equal(idleVm.primaryAction.label, '开始转播')

  const baseStatus = makeStatus({
    room_url: 'https://live.douyin.com/1',
    quality: 'OD',
    output_mode: 'auto',
    listen_host: '0.0.0.0',
    port: 5000,
    cookie: 'configured',
    upstream_proxy: '',
    chunk_size: 16384,
    transcode_preset: 'veryfast',
  })
  baseStatus.data.stream_enabled = true
  baseStatus.data.bytes_per_sec = 2 * 1024 * 1024
  baseStatus.data.result = {
    ok: true,
    platform: '抖音直播',
    is_live: true,
    anchor_name: '测试主播',
    title: '直播中',
    quality: 'OD',
    flv_url: '',
    m3u8_url: 'http://x/a.m3u8',
    selected_url: 'http://x/a.m3u8',
    selected_type: 'hls',
    codec: 'h265',
    hevc: true,
    output_mode: 'auto',
    error: '',
    resolved_at: 1,
  }

  const awaitingVm = deriveRelayViewModel(baseStatus, { loadingAction: null, formDirty: false })
  assert.equal(awaitingVm.phase, 'awaiting_obs')
  assert.equal(awaitingVm.primaryAction.label, '重新解析')

  const dirtyVm = deriveRelayViewModel(baseStatus, { loadingAction: null, formDirty: true })
  assert.equal(dirtyVm.primaryAction.label, '应用并切换')

  baseStatus.data.active_clients = 1
  const streamingVm = deriveRelayViewModel(baseStatus, { loadingAction: null, formDirty: false })
  assert.equal(streamingVm.phase, 'streaming')
  assert.equal(formatThroughput(streamingVm.telemetry.bytesPerSec), '2.0 MB/s')
  assert.equal(formatOutputModeLabel(streamingVm.telemetry.effectiveMode), 'HLS 代理')

  baseStatus.data.result = {
    ...baseStatus.data.result,
    ok: false,
    is_live: false,
    error: 'cookie expired',
    error_code: 'auth_required',
  }
  const authErrorVm = deriveRelayViewModel(baseStatus, { loadingAction: null, formDirty: false })
  assert.equal(authErrorVm.phase, 'error')
  assert.equal(authErrorVm.failure?.kind, 'auth_required')
  assert.equal(authErrorVm.failure?.recovery, 'open_cookie')
})

test('Relay restores saved form values and clears saved Cookie explicitly', async () => {
  const calls = []
  const synced = makeStatus({
    room_url: 'https://live.example/saved',
    quality: 'OD',
    output_mode: 'auto',
    listen_host: '0.0.0.0',
    port: 5000,
    cookie: 'configured',
    upstream_proxy: '',
    chunk_size: 16384,
    transcode_preset: 'veryfast',
  })
  const harness = createRelayHarness((channel, arg) => {
    calls.push([channel, arg])
    if (channel === 'updateSettings') {
      return Promise.resolve({
        ...synced,
        data: {
          ...synced.data,
          settings: { ...synced.data.settings, cookie: '' },
        },
      })
    }
    return Promise.resolve(synced)
  })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  let tree = harness.render()
  harness.runEffects()
  await flush()

  tree = harness.render()
  assert.equal(
    harness.find(tree, node => node.props?.id === 'relay-room-url').props.value,
    'https://live.example/saved',
  )
  harness
    .find(tree, node => node.props?.id === 'relay-room-url')
    .props.onChange({ target: { value: 'https://live.example/edited' } })
  tree = harness.render()
  assert.equal(
    harness.find(tree, node => node.props?.id === 'relay-room-url').props.value,
    'https://live.example/edited',
  )

  const restoreButton = harness.find(
    tree,
    node => typeof node.props?.onClick === 'function' && node.props.children === '还原',
  )
  assert.ok(restoreButton)
  restoreButton.props.onClick()
  tree = harness.render()
  assert.equal(
    harness.find(tree, node => node.props?.id === 'relay-room-url').props.value,
    'https://live.example/saved',
  )

  const clearCookieButton = harness.find(
    tree,
    node =>
      typeof node.props?.onClick === 'function' &&
      Array.isArray(node.props.children) &&
      node.props.children.includes('清除已存 Cookie'),
  )
  assert.ok(clearCookieButton)
  await clearCookieButton.props.onClick()
  const updateCall = calls.find(([channel]) => channel === 'updateSettings')
  assert.ok(updateCall)
  assert.equal(updateCall[1].cookie, '')
  assert.equal(updateCall[1].resolve, false)
})

test('Relay history labels ignore generic platform names when saving offline rooms and recover legacy corrupted labels', async () => {
  assert.equal(isGenericRelayLabel('抖音直播', '抖音直播', 'https://live.douyin.com/123456'), true)
  assert.equal(isGenericRelayLabel('B站直播', 'B站直播', 'https://live.bilibili.com/999'), true)
  assert.equal(isGenericRelayLabel('FLV 直链', undefined, 'https://pull.example.com/a.flv'), true)
  assert.equal(
    isGenericRelayLabel('自定义直播源_1a2b3c4d', '自定义直播源', 'https://a.test/live.flv'),
    false,
  )
  assert.equal(isGenericRelayLabel('主播张三', '抖音直播', 'https://live.douyin.com/123456'), false)

  assert.equal(
    buildRelayRoomLabel('抖音直播', '', '抖音直播', 'https://live.douyin.com/123456'),
    '',
  )
  assert.equal(
    buildRelayRoomLabel('主播张三', '带货专场', '抖音直播', 'https://live.douyin.com/123456'),
    '主播张三 / 带货专场',
  )
  assert.equal(
    resolveNextHistoryLabel(
      '抖音直播',
      '主播张三 / 带货专场',
      '抖音直播',
      'https://live.douyin.com/123456',
    ),
    '主播张三 / 带货专场',
  )
  assert.equal(
    resolveNextHistoryLabel(undefined, '抖音直播', '抖音直播', 'https://live.douyin.com/123456'),
    undefined,
  )
  assert.equal(
    formatRelayHistoryDisplayName({
      url: 'https://live.douyin.com/123456/',
      label: '抖音直播',
      platform: '抖音直播',
    }),
    'live.douyin.com/123456',
  )
  assert.equal(
    formatRelayHistoryDisplayName({
      url: 'https://live.douyin.com/123456/',
      label: '抖音直播',
      alias: '主力号',
      platform: '抖音直播',
    }),
    '主力号',
  )

  const historyStore = createRelayHarness().history

  const roomUrl = 'https://live.douyin.com/888999'
  historyStore.getState().addUrl(roomUrl, '测试主播 / 上午场', '抖音直播')
  historyStore.getState().setAlias(roomUrl, '主力号')
  assert.equal(historyStore.getState().urls[0].label, '测试主播 / 上午场')

  // Simulate clicking saved room when backend returns offline result echoing "抖音直播" or ""
  historyStore.getState().addUrl(roomUrl, '抖音直播', '抖音直播')
  historyStore.getState().addUrl(roomUrl, '', '抖音直播')
  assert.equal(historyStore.getState().urls[0].label, '测试主播 / 上午场')
  assert.equal(historyStore.getState().urls[0].alias, '主力号')

  // When a room only had a corrupted legacy "抖音直播" label, heal it to undefined + URL display
  const legacyUrl = 'https://live.douyin.com/777666'
  historyStore.getState().addUrl(legacyUrl, '抖音直播', '抖音直播')
  assert.equal(historyStore.getState().urls[0].label, undefined)
  assert.equal(
    formatRelayHistoryDisplayName(historyStore.getState().urls[0]),
    'live.douyin.com/777666',
  )
})

test('Relay saves successful offline and unnamed live sources to history, while skipping failed resolves', async () => {
  const roomUrl = 'https://live.douyin.com/123456'

  const runSave = async result => {
    const updated = makeStatus({
      room_url: roomUrl,
      quality: 'OD',
      output_mode: 'auto',
      upstream_proxy: '',
      transcode_preset: 'veryfast',
    })
    updated.data.stream_enabled = true
    updated.data.result = result
    const harness = createRelayHarness(() => Promise.resolve(updated))
    let tree = harness.render()
    harness
      .find(tree, node => node.props?.id === 'relay-room-url')
      .props.onChange({ target: { value: roomUrl } })
    tree = harness.render()
    harness
      .find(tree, node => node.props?.['data-testid'] === 'relay-primary-action')
      .props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    return Array.from(harness.history.getState().urls, item => [
      item.url,
      item.label,
      item.platform,
    ])
  }

  assert.deepEqual(
    await runSave({
      ok: false,
      platform: '抖音直播',
      is_live: false,
      anchor_name: '',
      title: '',
      selected_url: '',
      error_code: 'offline',
    }),
    [[roomUrl, undefined, '抖音直播']],
  )
  assert.deepEqual(
    await runSave({
      ok: true,
      platform: '抖音直播',
      is_live: true,
      anchor_name: '',
      title: '',
      selected_url: 'https://pull.example/live.flv',
    }),
    [[roomUrl, undefined, '抖音直播']],
  )
  assert.deepEqual(
    await runSave({
      ok: false,
      platform: '抖音直播',
      is_live: false,
      anchor_name: '',
      title: '请登录后重试',
      selected_url: '',
      error_code: 'auth_required',
    }),
    [],
  )
})
