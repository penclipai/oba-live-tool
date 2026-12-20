import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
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
