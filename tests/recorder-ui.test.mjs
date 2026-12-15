import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import {
  deriveRecorderSummary,
  formatBitrate,
  formatBytes,
  formatDurationSec,
  formatTimecode,
  parseBatchRoomLines,
  parseTimecode,
} from '../src/pages/Recorder/recorderModel.ts'

const repoRoot = path.resolve(import.meta.dirname, '..')

function deferred() {
  let resolve
  const promise = new Promise(nextResolve => {
    resolve = nextResolve
  })
  return { promise, resolve }
}

function loadRecorderStore(invoke) {
  const createZustandStub = initializer => {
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

  const source = fs.readFileSync(path.join(repoRoot, 'src/hooks/useRecorderStore.ts'), 'utf8')
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ESNext,
    },
  }).outputText

  const mod = { exports: {} }
  const intervals = []
  vm.runInNewContext(compiled, {
    module: mod,
    exports: mod.exports,
    require: id => {
      if (id === 'zustand') return { create: createZustandStub }
      if (id === 'shared/ipcChannels') {
        return {
          IPC_CHANNELS: {
            tasks: {
              recorder: {
                status: 'recorderStatus',
                listAssets: 'recorderListAssets',
              },
            },
          },
        }
      }
      throw new Error(`Unexpected store import: ${id}`)
    },
    window: {
      ipcRenderer: { invoke },
      setInterval(fn, ms) {
        const handle = { fn, ms }
        intervals.push(handle)
        return handle
      },
      clearInterval() {},
    },
  })

  return { useRecorderStore: mod.exports.useRecorderStore, intervals }
}

test('formatters and timecode parsers behave cleanly for telemetry and quick trim', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB')
  assert.equal(formatBitrate(2 * 1024 * 1024), '2.0 MB/s')
  assert.equal(formatDurationSec(3665), '01:01:05')
  assert.equal(formatTimecode(65.4), '00:01:05.4')
  assert.equal(parseTimecode('00:01:05.5'), 65.5)
  assert.equal(parseTimecode('02:30'), 150)
  assert.equal(parseTimecode('42'), 42)
  assert.equal(parseTimecode('bad'), null)
})

test('parseBatchRoomLines validates platform URLs, optional custom names, and deduplicates', () => {
  const input = [
    '# comment line',
    'https://live.douyin.com/123456,一号直播间',
    'https://live.douyin.com/123456,重复链接',
    'https://live.bilibili.com/9988 | B站房间',
    'https://unsupported.example.com/room',
  ].join('\n')

  const parsed = parseBatchRoomLines(input, 'BD')
  assert.equal(parsed.valid.length, 2)
  assert.equal(parsed.invalid.length, 1)
  assert.equal(parsed.valid[0].custom_name, '一号直播间')
  assert.equal(parsed.valid[0].quality, 'BD')
  assert.equal(parsed.valid[1].custom_name, 'B站房间')
})

test('deriveRecorderSummary counts states and formats disk free status', () => {
  const summary = deriveRecorderSummary({
    supported: true,
    serviceRunning: true,
    resourceReady: true,
    mediaBaseUrl: 'http://127.0.0.1:5000/',
    state: 'running',
    data: {
      service_id: 'oba-video-recorder',
      protocol_version: 1,
      monitor_running: true,
      active_recordings: 1,
      active_post_processes: 1,
      asset_count: 3,
      disk: {
        save_dir: 'D:\\rec',
        free_bytes: 10 * 1024 ** 3,
        total_bytes: 100 * 1024 ** 3,
        threshold_bytes: 2 * 1024 ** 3,
        disk_low: false,
      },
      settings: {},
      shared_cookies: {},
      tasks: [
        { id: '1', state: 'recording' },
        { id: '2', state: 'monitoring' },
        { id: '3', state: 'idle' },
        { id: '4', state: 'error' },
      ],
      logs: [],
      events: [],
    },
  })
  assert.equal(summary.recordingCount, 1)
  assert.equal(summary.monitoringCount, 1)
  assert.equal(summary.pausedCount, 1)
  assert.equal(summary.errorCount, 1)
  assert.equal(summary.postProcessCount, 1)
  assert.equal(summary.diskLow, false)
  assert.equal(summary.freeLabel, '剩余 10.0 GB')
})

test('useRecorderStore rejects stale polls started before a mutation', async () => {
  const pollDeferred = deferred()
  const { useRecorderStore } = loadRecorderStore(async channel => {
    if (channel === 'recorderStatus') return pollDeferred.promise
    return { ok: true, assets: [], mediaBaseUrl: 'http://127.0.0.1:5000/' }
  })

  const store = useRecorderStore.getState()
  const stalePoll = store.pollOnce()
  const epoch = store.beginMutation()
  const newerStatus = {
    supported: true,
    serviceRunning: true,
    resourceReady: true,
    mediaBaseUrl: 'http://127.0.0.1:5000/',
    state: 'running',
    data: {
      monitor_running: true,
      active_recordings: 1,
      active_post_processes: 0,
      asset_count: 0,
      tasks: [],
      logs: [],
      events: [],
      shared_cookies: {},
      settings: {},
      disk: {
        save_dir: '',
        free_bytes: 1000,
        total_bytes: 2000,
        threshold_bytes: 100,
        disk_low: false,
      },
      service_id: 'oba-video-recorder',
      protocol_version: 1,
    },
  }
  assert.equal(store.commitMutation(epoch, newerStatus), true)
  store.endMutation()

  pollDeferred.resolve({
    supported: true,
    serviceRunning: true,
    resourceReady: true,
    mediaBaseUrl: 'http://127.0.0.1:5000/',
    state: 'running',
    data: {
      monitor_running: false,
      active_recordings: 0,
      active_post_processes: 0,
      asset_count: 0,
      tasks: [],
      logs: [],
      events: [],
      shared_cookies: {},
      settings: {},
      disk: {
        save_dir: '',
        free_bytes: 1000,
        total_bytes: 2000,
        threshold_bytes: 100,
        disk_low: false,
      },
      service_id: 'oba-video-recorder',
      protocol_version: 1,
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  await stalePoll

  assert.equal(useRecorderStore.getState().status.data.monitor_running, true)
})
