import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  LAN_IO_HIGH_WATER_MARK,
  LAN_PUSH_CHUNK_SIZE,
  LanLibraryService,
  pickLanIPv4,
  planRangeResume,
} from '../electron/main/services/LanLibraryService.ts'

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oba-lan-'))
  return {
    dir,
    storePath: path.join(dir, 'lan-peers.json'),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

function createService(storePath, extra = {}) {
  return new LanLibraryService({
    storePath,
    clientName: '测试客户端',
    getLocalBaseUrl: () => extra.localBase ?? null,
    listLocalDirectories: async () => extra.directories ?? [],
    getLocalAsset: extra.getLocalAsset,
    registerPulled: extra.registerPulled ?? (async () => ({ ok: true })),
    createBonjour: () => null,
    fetchFn: extra.fetchFn,
    now: extra.now,
  })
}

test('pickLanIPv4 prefers RFC1918 addresses over link-local and virtual ones', () => {
  assert.equal(pickLanIPv4(['169.254.10.2', '192.168.1.20', '8.8.8.8']), '192.168.1.20')
  assert.equal(pickLanIPv4(['169.254.1.1', '10.0.0.8']), '10.0.0.8')
  assert.equal(pickLanIPv4(['127.0.0.1', '169.254.3.4']), '169.254.3.4')
})

test('planRangeResume appends on 206 and restarts on 200', () => {
  assert.equal(planRangeResume(0, 200), 'restart')
  assert.equal(planRangeResume(12, 206), 'append')
  assert.equal(planRangeResume(12, 200), 'restart')
  assert.equal(planRangeResume(12, 416), 'fail')
})

test('peer store persists manuals and deduplicates by host and port', async () => {
  const tmp = tmpStore()
  const ping = {
    ok: true,
    protocol_version: 1,
    device_id: 'device-1',
    device_name: '客厅主机',
  }
  const fetchFn = async url => {
    if (String(url).includes('/api/lan/ping')) {
      return new Response(JSON.stringify(ping), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response('{}', { status: 404 })
  }
  try {
    const first = createService(tmp.storePath, { fetchFn })
    await first.addManualPeer('192.168.1.20', 5000)
    await first.addManualPeer('192.168.1.20', 5000)
    const listed = first.listPeers()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].deviceName, '客厅主机')
    assert.equal(listed[0].paired, false)
    assert.equal('token' in listed[0], false)

    const second = createService(tmp.storePath, { fetchFn })
    const restored = second.listPeers()
    assert.equal(restored.length, 0)
    await second.start()
    const afterStart = second.listPeers()
    assert.equal(afterStart.length, 1)
    assert.equal(afterStart[0].host, '192.168.1.20')
    await second.stop()
  } finally {
    tmp.cleanup()
  }
})

test('downloadWithResume appends after a partial file using HTTP Range', async () => {
  const tmp = tmpStore()
  const payload = Buffer.from('abcdefghijklmnopqrstuvwxyz')
  const server = createServer((req, res) => {
    const range = req.headers.range
    if (range) {
      const start = Number.parseInt(String(range).replace('bytes=', '').split('-')[0], 10)
      const chunk = payload.subarray(start)
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
        'Content-Length': String(chunk.length),
      })
      res.end(chunk)
      return
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(payload.length),
    })
    res.end(payload)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const partPath = path.join(tmp.dir, 'clip.oba.part')
  fs.writeFileSync(partPath, payload.subarray(0, 10))
  try {
    const service = createService(tmp.storePath)
    await service.downloadWithResume({
      url: `http://127.0.0.1:${port}/media`,
      token: 'abc',
      partPath,
    })
    assert.equal(fs.readFileSync(partPath, 'utf8'), payload.toString('utf8'))
    await service.stop()
  } finally {
    await new Promise(resolve => server.close(resolve))
    tmp.cleanup()
  }
})

test('transfer queue tracks cancel retry and clear finished states', async () => {
  const tmp = tmpStore()
  const jobsSeen = []
  const service = new LanLibraryService({
    storePath: tmp.storePath,
    getLocalBaseUrl: () => null,
    listLocalDirectories: async () => [{ id: 'default', path: tmp.dir }],
    registerPulled: async () => ({ ok: true }),
    createBonjour: () => null,
    emitTransfer: job => jobsSeen.push({ ...job }),
    fetchFn: async url => {
      if (String(url).includes('/api/lan/ping')) {
        return new Response(
          JSON.stringify({
            ok: true,
            device_id: 'peer-1',
            device_name: '书房',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (String(url).includes('/api/lan/pair')) {
        return new Response(
          JSON.stringify({
            ok: true,
            token: 'tok',
            device_id: 'peer-1',
            device_name: '书房',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (String(url).includes('/api/lan/assets')) {
        return new Response(
          JSON.stringify({
            ok: true,
            assets: [
              {
                id: 'asset1',
                title: '片段',
                anchor_name: '主播',
                platform: '抖音直播',
                status: 'writing',
                size_bytes: 10,
                duration_sec: 1,
                created_at: 1,
                updated_at: 1,
                starred: false,
                tags: [],
                note: '',
                directory_id: 'default',
                directory_name: '默认',
                media_ext: 'mp4',
                has_thumb: false,
                width: 0,
                height: 0,
                container: 'mp4',
                codec: '',
                lan_thumb_url: '',
                lan_media_url: '',
                lan_preview_url: '/api/lan/preview/asset1',
              },
            ],
            directories: [],
            assets_revision: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    },
  })
  try {
    const peer = await service.addManualPeer('192.168.1.8', 5000)
    await service.pairPeer(peer.id, '123456')
    const created = await service.pullAssets({
      peerId: peer.id,
      assetIds: ['asset1'],
      targetDirectoryId: 'default',
    })
    assert.equal(created.length, 1)
    assert.equal(created[0].status, 'failed')
    const retried = service.retryTransfer(created[0].jobId)
    assert.ok(retried?.status === 'queued' || retried?.status === 'running')
    const cancelled = service.cancelTransfer(created[0].jobId)
    assert.equal(cancelled?.status, 'cancelled')
    const cleared = service.clearFinishedTransfers()
    assert.equal(cleared.length, 0)
  } finally {
    tmp.cleanup()
  }
})

test('pullAssets reuses an active job for the same peer asset and directory', async () => {
  const tmp = tmpStore()
  let releaseMedia
  const mediaGate = new Promise(resolve => {
    releaseMedia = resolve
  })
  const payload = Buffer.from('abcdefghij')
  const service = new LanLibraryService({
    storePath: tmp.storePath,
    getLocalBaseUrl: () => null,
    listLocalDirectories: async () => [{ id: 'default', path: tmp.dir }],
    registerPulled: async () => ({ ok: true }),
    createBonjour: () => null,
    fetchFn: async url => {
      const href = String(url)
      if (href.includes('/api/lan/ping')) {
        return new Response(
          JSON.stringify({ ok: true, device_id: 'peer-1', device_name: '书房' }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        )
      }
      if (href.includes('/api/lan/pair')) {
        return new Response(
          JSON.stringify({ ok: true, token: 'tok', device_id: 'peer-1', device_name: '书房' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (href.includes('/api/lan/assets')) {
        return new Response(
          JSON.stringify({
            ok: true,
            assets: [
              {
                id: 'asset1',
                title: '片段',
                anchor_name: '主播',
                platform: '抖音直播',
                status: 'ready',
                size_bytes: payload.length,
                duration_sec: 1,
                created_at: 1,
                updated_at: 1,
                starred: false,
                tags: [],
                note: '',
                directory_id: 'default',
                directory_name: '默认',
                media_ext: 'mp4',
                has_thumb: false,
                width: 0,
                height: 0,
                container: 'mp4',
                codec: '',
                lan_thumb_url: '',
                lan_media_url: '/api/lan/media/asset1',
                lan_preview_url: '',
              },
            ],
            directories: [],
            assets_revision: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (href.includes('/api/lan/media/')) {
        await mediaGate
        return new Response(payload, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length) },
        })
      }
      return new Response('{}', { status: 404 })
    },
  })
  try {
    const peer = await service.addManualPeer('192.168.1.8', 5000)
    await service.pairPeer(peer.id, '123456')
    const first = await service.pullAssets({
      peerId: peer.id,
      assetIds: ['asset1'],
      targetDirectoryId: 'default',
    })
    const second = await service.pullAssets({
      peerId: peer.id,
      assetIds: ['asset1'],
      targetDirectoryId: 'default',
    })
    assert.equal(first.length, 1)
    assert.equal(second.length, 1)
    assert.equal(second[0].jobId, first[0].jobId)
    assert.equal(service.listTransfers().length, 1)
    releaseMedia()
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && service.listTransfers()[0]?.status !== 'completed') {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(service.listTransfers()[0]?.status, 'completed')
  } finally {
    releaseMedia?.()
    tmp.cleanup()
  }
})

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function remoteAsset(overrides = {}) {
  return {
    id: 'asset1',
    title: '片段',
    anchor_name: '主播',
    platform: '抖音直播',
    status: 'ready',
    size_bytes: 10,
    duration_sec: 1,
    created_at: 1,
    updated_at: 1,
    starred: false,
    tags: [],
    note: '',
    directory_id: 'default',
    directory_name: '默认',
    media_ext: 'mp4',
    has_thumb: false,
    width: 0,
    height: 0,
    container: 'mp4',
    codec: '',
    lan_thumb_url: '',
    lan_media_url: '/api/lan/media/asset1',
    lan_preview_url: '',
    ...overrides,
  }
}

test('updatePeerAssetMetadata and deletePeerAsset call remote manage APIs', async () => {
  const tmp = tmpStore()
  const calls = []
  const service = createService(tmp.storePath, {
    fetchFn: async (url, init = {}) => {
      const href = String(url)
      calls.push({ href, method: init.method || 'GET', body: init.body })
      if (href.includes('/api/lan/ping')) {
        return jsonResponse({ ok: true, device_id: 'peer-1', device_name: '书房' })
      }
      if (href.includes('/api/lan/pair')) {
        return jsonResponse({ ok: true, token: 'tok', device_id: 'peer-1', device_name: '书房' })
      }
      if (href.includes('/metadata')) {
        return jsonResponse({
          ok: true,
          asset: remoteAsset({ title: '新标题', starred: true, tags: ['LAN'], note: '备注' }),
        })
      }
      if (href.includes('/delete')) {
        return jsonResponse({ ok: true, id: 'asset1' })
      }
      return jsonResponse({}, 404)
    },
  })
  try {
    const peer = await service.addManualPeer('192.168.1.8', 5000)
    await service.pairPeer(peer.id, '123456')
    const updated = await service.updatePeerAssetMetadata(peer.id, 'asset1', {
      title: '新标题',
      starred: true,
      tags: ['LAN'],
      note: '备注',
    })
    assert.equal(updated.title, '新标题')
    assert.equal(updated.starred, true)
    const deleted = await service.deletePeerAsset(peer.id, 'asset1')
    assert.equal(deleted.ok, true)
    assert.ok(calls.some(item => item.href.includes('/api/lan/assets/asset1/metadata')))
    assert.ok(calls.some(item => item.href.includes('/api/lan/assets/asset1/delete')))
  } finally {
    tmp.cleanup()
  }
})

test('pushAssets chunks uploads, resumes after 409, and deduplicates active jobs', async () => {
  const tmp = tmpStore()
  const filePath = path.join(tmp.dir, 'local-clip.mp4')
  const payload = Buffer.alloc(LAN_PUSH_TEST_BYTES, 7)
  fs.writeFileSync(filePath, payload)
  let uploaded = 0
  let sawMismatch = false
  let releaseFirstChunk
  const firstChunkGate = new Promise(resolve => {
    releaseFirstChunk = resolve
  })
  const service = createService(tmp.storePath, {
    getLocalAsset: async id =>
      id === 'local1'
        ? {
            id: 'local1',
            title: '本机片段',
            anchor_name: '主播',
            platform: '抖音直播',
            file_path: filePath,
            file_name: 'local-clip.mp4',
            status: 'ready',
            size_bytes: payload.length,
            starred: true,
            tags: ['推送'],
            note: '备注',
            file_exists: true,
          }
        : null,
    fetchFn: async (url, init = {}) => {
      const href = String(url)
      if (href.includes('/api/lan/ping')) {
        return jsonResponse({ ok: true, device_id: 'peer-1', device_name: '书房' })
      }
      if (href.includes('/api/lan/pair')) {
        return jsonResponse({ ok: true, token: 'tok', device_id: 'peer-1', device_name: '书房' })
      }
      if (
        href.includes('/api/lan/assets') &&
        !href.includes('/metadata') &&
        !href.includes('/delete')
      ) {
        return jsonResponse({
          ok: true,
          can_manage: true,
          assets: [],
          directories: [{ id: 'default', name: '默认', is_recording_target: true }],
          assets_revision: 1,
        })
      }
      if (href.includes('/api/lan/push/init')) {
        uploaded = 0
        return jsonResponse({
          ok: true,
          session_id: 'sess-1',
          chunk_size: 4,
          uploaded_bytes: 0,
        })
      }
      if (href.includes('/chunk')) {
        await firstChunkGate
        const headers = init.headers
        const offset = Number(
          (typeof headers?.get === 'function'
            ? headers.get('X-Upload-Offset')
            : headers?.['X-Upload-Offset'] || headers?.['x-upload-offset']) || 0,
        )
        if (!sawMismatch) {
          sawMismatch = true
          return jsonResponse({ error: 'offset', uploaded_bytes: uploaded }, 409)
        }
        if (offset !== uploaded) {
          return jsonResponse({ error: 'offset', uploaded_bytes: uploaded }, 409)
        }
        const chunk = Buffer.from(init.body)
        uploaded += chunk.length
        return jsonResponse({ ok: true, uploaded_bytes: uploaded })
      }
      if (href.includes('/commit')) {
        assert.equal(uploaded, payload.length)
        return jsonResponse({ ok: true, asset: remoteAsset({ id: 'pushed1' }) })
      }
      return jsonResponse({}, 404)
    },
  })
  try {
    const peer = await service.addManualPeer('192.168.1.8', 5000)
    await service.pairPeer(peer.id, '123456')
    const first = await service.pushAssets({
      peerId: peer.id,
      assetIds: ['local1'],
      targetDirectoryId: 'default',
    })
    const second = await service.pushAssets({
      peerId: peer.id,
      assetIds: ['local1'],
      targetDirectoryId: 'default',
    })
    assert.equal(first[0].jobId, second[0].jobId)
    assert.equal(first[0].direction, 'push')
    releaseFirstChunk()
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && service.listTransfers()[0]?.status !== 'completed') {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(service.listTransfers()[0]?.status, 'completed')
    assert.equal(service.listTransfers()[0]?.bytesTransferred, payload.length)
  } finally {
    releaseFirstChunk?.()
    tmp.cleanup()
  }
})

test('push cancel deletes remote session and retry can restart', async () => {
  const tmp = tmpStore()
  const filePath = path.join(tmp.dir, 'cancel-clip.mp4')
  fs.writeFileSync(filePath, Buffer.from('abcdefghij'))
  const deleted = []
  let releaseChunk
  const chunkGate = new Promise(resolve => {
    releaseChunk = resolve
  })
  const service = createService(tmp.storePath, {
    getLocalAsset: async () => ({
      id: 'local1',
      title: '取消片段',
      anchor_name: '主播',
      platform: '抖音直播',
      file_path: filePath,
      file_name: 'cancel-clip.mp4',
      status: 'ready',
      size_bytes: 10,
      starred: false,
      tags: [],
      note: '',
      file_exists: true,
    }),
    fetchFn: async (url, init = {}) => {
      const href = String(url)
      if (href.includes('/api/lan/ping')) {
        return jsonResponse({ ok: true, device_id: 'peer-1', device_name: '书房' })
      }
      if (href.includes('/api/lan/pair')) {
        return jsonResponse({ ok: true, token: 'tok', device_id: 'peer-1', device_name: '书房' })
      }
      if (href.includes('/api/lan/assets')) {
        return jsonResponse({
          ok: true,
          can_manage: true,
          assets: [],
          directories: [{ id: 'default', name: '默认', is_recording_target: true }],
        })
      }
      if (href.includes('/api/lan/push/init')) {
        return jsonResponse({
          ok: true,
          session_id: 'sess-cancel',
          chunk_size: 4,
          uploaded_bytes: 0,
        })
      }
      if (href.includes('/chunk')) {
        await chunkGate
        return jsonResponse({ ok: true, uploaded_bytes: 10 })
      }
      if (init.method === 'DELETE' && href.includes('/api/lan/push/')) {
        deleted.push(href)
        return jsonResponse({ ok: true, session_id: 'sess-cancel' })
      }
      return jsonResponse({}, 404)
    },
  })
  try {
    const peer = await service.addManualPeer('192.168.1.8', 5000)
    await service.pairPeer(peer.id, '123456')
    const created = await service.pushAssets({ peerId: peer.id, assetIds: ['local1'] })
    const deadline = Date.now() + 1000
    while (Date.now() < deadline && service.listTransfers()[0]?.status !== 'running') {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const cancelled = service.cancelTransfer(created[0].jobId)
    assert.equal(cancelled?.status, 'cancelled')
    releaseChunk()
    const waitDelete = Date.now() + 1000
    while (Date.now() < waitDelete && deleted.length === 0) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.ok(deleted.length >= 1)
  } finally {
    releaseChunk?.()
    tmp.cleanup()
  }
})

test('uploadWithResume recovers from commit 404 by re-init and re-upload', async () => {
  const tmp = tmpStore()
  const filePath = path.join(tmp.dir, 'commit-404.mp4')
  const payload = Buffer.from('abcdefghijkl')
  fs.writeFileSync(filePath, payload)
  let uploaded = 0
  let initCount = 0
  let commitCount = 0
  const service = createService(tmp.storePath, {
    fetchFn: async (url, init = {}) => {
      const href = String(url)
      if (href.includes('/api/lan/push/init')) {
        initCount += 1
        uploaded = 0
        return jsonResponse({
          ok: true,
          session_id: `sess-${initCount}`,
          chunk_size: 4,
          uploaded_bytes: 0,
        })
      }
      if (href.includes('/chunk')) {
        const chunk = Buffer.from(init.body)
        uploaded += chunk.length
        return jsonResponse({ ok: true, uploaded_bytes: uploaded })
      }
      if (href.includes('/commit')) {
        commitCount += 1
        if (commitCount === 1) {
          return jsonResponse({ error: '推送会话不存在或已过期。' }, 404)
        }
        assert.equal(uploaded, payload.length)
        return jsonResponse({ ok: true, asset: remoteAsset({ id: 'pushed-404' }) })
      }
      return jsonResponse({}, 404)
    },
  })
  try {
    await service.uploadWithResume({
      peer: { host: '192.168.1.8', port: 5000 },
      token: 'tok',
      filePath,
      filename: 'commit-404.mp4',
      totalBytes: payload.length,
      targetDirectoryId: 'default',
    })
    assert.equal(initCount, 2)
    assert.equal(commitCount, 2)
  } finally {
    tmp.cleanup()
  }
})

const LAN_PUSH_TEST_BYTES = 12

test('LAN transfer defaults use 16 MB push chunks and 4 MB I/O buffers', () => {
  assert.equal(LAN_PUSH_CHUNK_SIZE, 16 * 1024 * 1024)
  assert.equal(LAN_IO_HIGH_WATER_MARK, 4 * 1024 * 1024)
})

test('downloadWithResume fetch fallback still resumes with injected fetchFn', async () => {
  const tmp = tmpStore()
  const payload = Buffer.from('abcdefghijklmnopqrstuvwxyz')
  const partPath = path.join(tmp.dir, 'clip-fetch.oba.part')
  fs.writeFileSync(partPath, payload.subarray(0, 8))
  const service = createService(tmp.storePath, {
    fetchFn: async (_url, init = {}) => {
      const range = init.headers?.Range || init.headers?.range
      assert.equal(range, 'bytes=8-')
      const chunk = payload.subarray(8)
      return new Response(chunk, {
        status: 206,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes 8-${payload.length - 1}/${payload.length}`,
          'Content-Length': String(chunk.length),
        },
      })
    },
  })
  try {
    await service.downloadWithResume({
      url: 'http://127.0.0.1:9/media',
      token: 'abc',
      partPath,
    })
    assert.equal(fs.readFileSync(partPath, 'utf8'), payload.toString('utf8'))
  } finally {
    tmp.cleanup()
  }
})

test('native HTTP download streams a larger payload and reports completion', async () => {
  const tmp = tmpStore()
  const payload = Buffer.alloc(256 * 1024, 9)
  const server = createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(payload.length),
    })
    res.end(payload)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const partPath = path.join(tmp.dir, 'native.oba.part')
  const service = createService(tmp.storePath)
  try {
    await service.downloadWithResume({
      url: `http://127.0.0.1:${port}/media`,
      token: 'abc',
      partPath,
    })
    assert.equal(fs.readFileSync(partPath).equals(payload), true)
  } finally {
    await service.stop()
    await new Promise(resolve => server.close(resolve))
    tmp.cleanup()
  }
})

test('native HTTP push streams file ranges without injecting fetchFn', async () => {
  const tmp = tmpStore()
  const filePath = path.join(tmp.dir, 'native-push.mp4')
  const payload = Buffer.alloc(64 * 1024, 3)
  fs.writeFileSync(filePath, payload)
  let uploaded = Buffer.alloc(0)
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      if (req.url === '/api/lan/push/init') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            session_id: 'sess-native',
            uploaded_bytes: 0,
            chunk_size: 64 * 1024,
          }),
        )
        return
      }
      if (req.url === '/api/lan/push/sess-native/chunk') {
        uploaded = Buffer.concat([uploaded, body])
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, uploaded_bytes: uploaded.length }))
        return
      }
      if (req.url === '/api/lan/push/sess-native/commit') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: uploaded.equals(payload), asset: { id: 'pushed' } }))
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end('{}')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const service = createService(tmp.storePath)
  try {
    await service.uploadWithResume({
      peer: { host: '127.0.0.1', port },
      token: 'tok',
      filePath,
      filename: 'native-push.mp4',
      totalBytes: payload.length,
    })
    assert.equal(uploaded.equals(payload), true)
  } finally {
    await service.stop()
    await new Promise(resolve => server.close(resolve))
    tmp.cleanup()
  }
})

test('mDNS discovery prefers referer IPv4 over virtual RFC1918 interface addresses', async () => {
  const tmp = tmpStore()
  let onUp = null
  const service = new LanLibraryService({
    storePath: tmp.storePath,
    clientName: '测试客户端',
    getLocalBaseUrl: () => null,
    listLocalDirectories: async () => [],
    registerPulled: async () => ({ ok: true }),
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          ok: true,
          device_id: 'dev-lan-1',
          device_name: '录播机',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    createBonjour: () => ({
      publish: () => ({ name: 'self', type: 'obalive', port: 5000, stop: () => {} }),
      find: () => ({
        on: (event, listener) => {
          if (event === 'up') onUp = listener
        },
        stop: () => {},
      }),
      unpublishAll: () => {},
      destroy: () => {},
    }),
  })
  try {
    await service.start()
    assert.equal(typeof onUp, 'function')
    onUp({
      name: '录播机',
      type: 'obalive',
      port: 5000,
      addresses: ['172.28.64.1', '10.0.0.1', '192.168.1.30'],
      referer: { address: '192.168.1.30' },
      txt: { deviceId: 'dev-lan-1', deviceName: '录播机', port: '5000' },
    })
    const peers = service.listPeers()
    assert.equal(peers.length, 1)
    assert.equal(peers[0].host, '192.168.1.30')
  } finally {
    await service.stop()
    tmp.cleanup()
  }
})

test('native HTTP download requests configure 4 MB socket and response highWaterMark', async () => {
  const tmp = tmpStore()
  const server = createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': '4',
    })
    res.end('abcd')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const service = createService(tmp.storePath)
  try {
    const res = await service.requestNative(`http://127.0.0.1:${port}/media`, {})
    assert.equal(res.readableHighWaterMark, LAN_IO_HIGH_WATER_MARK)
    assert.equal(res.socket?.readableHighWaterMark, LAN_IO_HIGH_WATER_MARK)
    res.resume()
    await new Promise(resolve => res.on('end', resolve))
  } finally {
    await service.stop()
    await new Promise(resolve => server.close(resolve))
    tmp.cleanup()
  }
})
