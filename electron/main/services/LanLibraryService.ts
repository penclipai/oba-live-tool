import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import Bonjour from 'bonjour-service'

type BonjourServiceRecord = {
  name: string
  type: string
  port: number
  addresses?: string[]
  txt?: unknown
  referer?: { address: string }
  stop?: () => void
}

type BonjourBrowser = {
  on: (event: string, listener: (service: BonjourServiceRecord) => void) => void
  stop: () => void
}

type BonjourInstance = {
  publish: (opts: {
    name: string
    type: string
    protocol?: 'tcp' | 'udp'
    port: number
    txt?: Record<string, string>
  }) => BonjourServiceRecord
  find: (opts: { type: string; protocol?: 'tcp' | 'udp' }) => BonjourBrowser
  unpublishAll: () => void
  destroy: () => void
}

export const LAN_PROTOCOL_VERSION = 1
export const LAN_PULL_CONCURRENCY = 2
export const LAN_TRANSFER_CONCURRENCY = 2
export const LAN_PUSH_CHUNK_SIZE = 16 * 1024 * 1024
export const LAN_IO_HIGH_WATER_MARK = 4 * 1024 * 1024
export const LAN_PING_INTERVAL_MS = 8000
export const LAN_PROGRESS_THROTTLE_MS = 200

export type LanTransferDirection = 'pull' | 'push'
export type LanClientPermission = 'read' | 'manage'

export type LanPeerSource = 'mdns' | 'manual'

export interface LanPeerPublic {
  id: string
  host: string
  port: number
  deviceId: string
  deviceName: string
  online: boolean
  paired: boolean
  source: LanPeerSource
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

export type LanTransferStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export interface LanTransferJob {
  jobId: string
  direction: LanTransferDirection
  peerId: string
  peerName: string
  assetId: string
  title: string
  status: LanTransferStatus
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
  port: number
  lan_urls: string[]
  allow_remote_manage: boolean
  paired_clients: Array<{
    client_id: string
    client_name: string
    permission: LanClientPermission
    created_at: number
    last_seen_at: number
  }>
}

export interface LanLocalAssetSnapshot {
  id: string
  title: string
  anchor_name: string
  platform: string
  file_path: string
  file_name: string
  status: string
  size_bytes: number
  starred: boolean
  tags: string[]
  note: string
  file_exists?: boolean
}

interface StoredManualPeer {
  id: string
  host: string
  port: number
  deviceId?: string
  deviceName?: string
}

interface StoredPairedPeer {
  token: string
  deviceId: string
  deviceName: string
  clientId: string
}

interface PeerStoreFile {
  clientId: string
  clientName: string
  manuals: StoredManualPeer[]
  paired: Record<string, StoredPairedPeer>
}

interface InternalPeer {
  id: string
  host: string
  port: number
  deviceId: string
  deviceName: string
  online: boolean
  source: LanPeerSource
  lastSeenAt: number
}

interface InternalJob extends LanTransferJob {
  targetDirectoryId: string
  abort?: AbortController
  lastEmitAt: number
  lastBytes: number
  lastSpeedAt: number
  pushSessionId?: string
}

export interface LanLibraryDeps {
  storePath: string
  fetchFn?: typeof fetch
  now?: () => number
  clientName?: string
  getLocalBaseUrl: () => string | null
  listLocalDirectories: () => Promise<Array<{ id: string; path: string }>>
  getLocalAsset?: (assetId: string) => Promise<LanLocalAssetSnapshot | null>
  registerPulled: (payload: {
    file_path: string
    directory_id: string
    title?: string
    anchor_name?: string
    platform?: string
    starred?: boolean
    tags?: string[]
    note?: string
  }) => Promise<{ ok: boolean; error?: string }>
  emitPeers?: (peers: LanPeerPublic[]) => void
  emitTransfer?: (job: LanTransferJob) => void
  createBonjour?: () => BonjourInstance | null
}

export function isRfc1918Ipv4(ip: string): boolean {
  const parts = ip.split('.').map(part => Number.parseInt(part, 10))
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false
  }
  if (parts[0] === 10) return true
  if (parts[0] === 192 && parts[1] === 168) return true
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
  return false
}

export function isLinkLocalIpv4(ip: string): boolean {
  return ip.startsWith('169.254.')
}

export function pickLanIPv4(addresses: string[]): string {
  const ipv4 = addresses.filter(
    addr => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(addr) && !addr.startsWith('127.'),
  )
  const rfc1918 = ipv4.find(isRfc1918Ipv4)
  if (rfc1918) return rfc1918
  const nonLinkLocal = ipv4.find(addr => !isLinkLocalIpv4(addr))
  if (nonLinkLocal) return nonLinkLocal
  return ipv4[0] || ''
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp`
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  fs.renameSync(tmpPath, filePath)
}

export function sanitizeFileStem(value: string, fallback = 'clip'): string {
  const cleaned = value.replace(/[\\/:*?"<>|]+/g, '_').replace(/^[.\s]+|[.\s]+$/g, '')
  return (cleaned.slice(0, 80) || fallback).trim() || fallback
}

export function uniqueDestinationPath(directory: string, fileName: string): string {
  const ext = path.extname(fileName)
  const stem = path.basename(fileName, ext) || 'clip'
  let candidate = path.join(directory, `${stem}${ext}`)
  let index = 1
  while (fs.existsSync(candidate)) {
    candidate = path.join(directory, `${stem} (${index})${ext}`)
    index += 1
  }
  return candidate
}

export function planRangeResume(
  existingBytes: number,
  status: number,
): 'append' | 'restart' | 'fail' {
  if (existingBytes <= 0) return status === 200 || status === 206 ? 'restart' : 'fail'
  if (status === 206) return 'append'
  if (status === 200) return 'restart'
  return 'fail'
}

function txtValue(txt: unknown, key: string): string {
  if (!txt || typeof txt !== 'object') return ''
  const value = (txt as Record<string, unknown>)[key]
  if (typeof value === 'string') return value
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  return value == null ? '' : String(value)
}

function publicJob(job: InternalJob): LanTransferJob {
  const transferred = job.bytesTransferred || job.bytesDownloaded || 0
  return {
    jobId: job.jobId,
    direction: job.direction || 'pull',
    peerId: job.peerId,
    peerName: job.peerName,
    assetId: job.assetId,
    title: job.title,
    status: job.status,
    bytesDownloaded: transferred,
    bytesTransferred: transferred,
    totalBytes: job.totalBytes,
    speedBps: job.speedBps,
    ...(job.error ? { error: job.error } : {}),
  }
}

export class LanLibraryService {
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private store: PeerStoreFile
  private peers = new Map<string, InternalPeer>()
  private jobs = new Map<string, InternalJob>()
  private queue: string[] = []
  private running = 0
  private bonjour: BonjourInstance | null = null
  private published: BonjourServiceRecord | null = null
  private browserStop: (() => void) | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private started = false
  private localDeviceId = ''
  private publishedKey = ''

  private readonly fetchFnInjected: boolean
  private readonly httpAgent: http.Agent | null

  constructor(private readonly deps: LanLibraryDeps) {
    this.fetchFnInjected = typeof deps.fetchFn === 'function'
    this.fetchFn = deps.fetchFn ?? fetch
    this.httpAgent = this.fetchFnInjected
      ? null
      : new http.Agent({ keepAlive: true, maxSockets: 8 })
    this.now = deps.now ?? Date.now
    this.store = this.loadStore()
  }

  getClientId(): string {
    return this.store.clientId
  }

  listPeers(): LanPeerPublic[] {
    return [...this.peers.values()]
      .map(peer => this.toPublicPeer(peer))
      .sort((a, b) => a.deviceName.localeCompare(b.deviceName, 'zh-CN'))
  }

  listTransfers(): LanTransferJob[] {
    return [...this.jobs.values()].map(publicJob)
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.restoreManualPeers()
    this.startBrowser()
    await this.syncPublishState()
    await this.refreshPeers()
    this.pingTimer = setInterval(() => {
      void this.syncPublishState()
      void this.refreshPeers()
    }, LAN_PING_INTERVAL_MS)
  }

  async stop(): Promise<void> {
    this.started = false
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    this.unpublish()
    this.browserStop?.()
    this.browserStop = null
    try {
      this.bonjour?.destroy()
    } catch {}
    this.bonjour = null
    this.httpAgent?.destroy()
    for (const job of this.jobs.values()) {
      job.abort?.abort()
    }
  }

  async refreshPeers(): Promise<LanPeerPublic[]> {
    await Promise.all([...this.peers.values()].map(peer => this.pingPeer(peer)))
    this.emitPeers()
    return this.listPeers()
  }

  async addManualPeer(host: string, port: number): Promise<LanPeerPublic> {
    const cleanedHost = host.trim()
    const cleanedPort = Number(port)
    if (!cleanedHost) throw new Error('请填写设备 IP 或主机名。')
    if (!Number.isInteger(cleanedPort) || cleanedPort <= 0 || cleanedPort > 65535) {
      throw new Error('端口无效。')
    }
    const ping = await this.pingHost(cleanedHost, cleanedPort)
    const id = ping.device_id || `manual:${cleanedHost}:${cleanedPort}`
    const existingManual = this.store.manuals.find(
      item => item.id === id || (item.host === cleanedHost && item.port === cleanedPort),
    )
    if (existingManual) {
      existingManual.id = id
      existingManual.host = cleanedHost
      existingManual.port = cleanedPort
      existingManual.deviceId = ping.device_id
      existingManual.deviceName = ping.device_name
    } else {
      this.store.manuals.push({
        id,
        host: cleanedHost,
        port: cleanedPort,
        deviceId: ping.device_id,
        deviceName: ping.device_name,
      })
    }
    this.persistStore()
    this.upsertPeer({
      id,
      host: cleanedHost,
      port: cleanedPort,
      deviceId: ping.device_id,
      deviceName: ping.device_name || cleanedHost,
      online: true,
      source: this.peers.get(id)?.source === 'mdns' ? 'mdns' : 'manual',
      lastSeenAt: this.now(),
    })
    this.emitPeers()
    const saved = this.peers.get(id)
    if (!saved) throw new Error('保存局域网设备失败。')
    return this.toPublicPeer(saved)
  }

  async pairPeer(peerId: string, pairingCode: string): Promise<LanPeerPublic> {
    const peer = this.requirePeer(peerId)
    const response = await this.fetchFn(`http://${peer.host}:${peer.port}/api/lan/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pairing_code: pairingCode.trim(),
        client_id: this.store.clientId,
        client_name: this.store.clientName,
      }),
    })
    const body = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      token?: string
      device_id?: string
      device_name?: string
      error?: string
    }
    if (!response.ok || !body.token) {
      throw new Error(body.error || `配对失败（HTTP ${response.status}）。`)
    }
    const deviceId = body.device_id || peer.deviceId || peer.id
    this.store.paired[deviceId] = {
      token: body.token,
      deviceId,
      deviceName: body.device_name || peer.deviceName,
      clientId: this.store.clientId,
    }
    if (deviceId !== peer.id) {
      this.peers.delete(peer.id)
      peer.id = deviceId
    }
    peer.deviceId = deviceId
    peer.deviceName = body.device_name || peer.deviceName
    peer.online = true
    peer.lastSeenAt = this.now()
    this.peers.set(peer.id, peer)
    this.persistStore()
    this.emitPeers()
    return this.toPublicPeer(peer)
  }

  unpairPeer(peerId: string): LanPeerPublic[] {
    const peer = this.peers.get(peerId)
    const keys = [peerId, peer?.deviceId || ''].filter(Boolean)
    for (const key of keys) delete this.store.paired[key]
    this.persistStore()
    this.emitPeers()
    return this.listPeers()
  }

  removePeer(peerId: string): LanPeerPublic[] {
    this.unpairPeer(peerId)
    this.store.manuals = this.store.manuals.filter(item => item.id !== peerId)
    this.persistStore()
    const peer = this.peers.get(peerId)
    if (peer?.source === 'manual') this.peers.delete(peerId)
    this.emitPeers()
    return this.listPeers()
  }

  async getPeerAssets(peerId: string): Promise<{
    assets: LanRemoteAsset[]
    directories: LanRemoteDirectory[]
    assets_revision: number
    can_manage: boolean
  }> {
    const peer = this.requirePeer(peerId)
    const token = this.requireToken(peer)
    const response = await this.fetchFn(`http://${peer.host}:${peer.port}/api/lan/assets`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const body = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      error?: string
      assets?: LanRemoteAsset[]
      directories?: LanRemoteDirectory[]
      assets_revision?: number
      can_manage?: boolean
    }
    if (!response.ok)
      throw new Error(body.error || `无法读取远程素材库（HTTP ${response.status}）。`)
    const assets = (body.assets ?? []).map(asset => this.withAbsoluteUrls(peer, token, asset))
    return {
      assets,
      directories: body.directories ?? [],
      assets_revision: Number(body.assets_revision || 0),
      can_manage: Boolean(body.can_manage),
    }
  }

  async updatePeerAssetMetadata(
    peerId: string,
    assetId: string,
    patch: { title?: string; starred?: boolean; tags?: string[]; note?: string },
  ): Promise<LanRemoteAsset> {
    const peer = this.requirePeer(peerId)
    const token = this.requireToken(peer)
    const response = await this.fetchFn(
      `http://${peer.host}:${peer.port}/api/lan/assets/${encodeURIComponent(assetId)}/metadata`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(patch),
      },
    )
    const body = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      error?: string
      asset?: LanRemoteAsset
    }
    if (!response.ok || !body.asset) {
      throw new Error(body.error || `更新远程素材失败（HTTP ${response.status}）。`)
    }
    return this.withAbsoluteUrls(peer, token, body.asset)
  }

  async deletePeerAsset(peerId: string, assetId: string): Promise<{ ok: boolean; id: string }> {
    const peer = this.requirePeer(peerId)
    const token = this.requireToken(peer)
    const response = await this.fetchFn(
      `http://${peer.host}:${peer.port}/api/lan/assets/${encodeURIComponent(assetId)}/delete`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
    )
    const body = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      id?: string
      error?: string
    }
    if (!response.ok) {
      throw new Error(body.error || `删除远程素材失败（HTTP ${response.status}）。`)
    }
    return { ok: true, id: body.id || assetId }
  }

  async pullAssets(payload: {
    peerId: string
    assetIds: string[]
    targetDirectoryId: string
  }): Promise<LanTransferJob[]> {
    const peer = this.requirePeer(payload.peerId)
    this.requireToken(peer)
    const remote = await this.getPeerAssets(payload.peerId)
    const wanted = new Set(payload.assetIds)
    const created: LanTransferJob[] = []
    for (const asset of remote.assets) {
      if (!wanted.has(asset.id)) continue
      const active = this.findActiveTransfer('pull', peer.id, asset.id, payload.targetDirectoryId)
      if (active) {
        created.push(publicJob(active))
        continue
      }
      if (asset.status === 'writing') {
        const job = this.createJob(peer, asset, payload.targetDirectoryId, 'pull')
        job.status = 'failed'
        job.error = '素材仍在录制写入中，暂不可复制。'
        this.jobs.set(job.jobId, job)
        this.emitTransfer(job, true)
        created.push(publicJob(job))
        continue
      }
      const job = this.createJob(peer, asset, payload.targetDirectoryId, 'pull')
      this.jobs.set(job.jobId, job)
      this.queue.push(job.jobId)
      this.emitTransfer(job, true)
      created.push(publicJob(job))
    }
    this.pumpQueue()
    return created
  }

  async pushAssets(payload: {
    peerId: string
    assetIds: string[]
    targetDirectoryId?: string
  }): Promise<LanTransferJob[]> {
    const peer = this.requirePeer(payload.peerId)
    this.requireToken(peer)
    if (!peer.online) throw new Error('该设备当前离线，无法推送。')
    const remote = await this.getPeerAssets(payload.peerId)
    if (!remote.can_manage) {
      throw new Error('对方尚未授权本机进行远端管理与推送。')
    }
    const accessibleDirs = remote.directories.filter(item => item.accessible !== false)
    const recordingDir =
      accessibleDirs.find(item => item.is_recording_target)?.id ||
      accessibleDirs[0]?.id ||
      remote.directories.find(item => item.is_recording_target)?.id ||
      remote.directories[0]?.id ||
      'default'
    const targetDirectoryId = payload.targetDirectoryId || recordingDir
    const created: LanTransferJob[] = []
    for (const assetId of payload.assetIds) {
      const local = await this.requireLocalAsset(assetId)
      const active = this.findActiveTransfer('push', peer.id, assetId, targetDirectoryId)
      if (active) {
        created.push(publicJob(active))
        continue
      }
      const job = this.createPushJob(peer, local, targetDirectoryId)
      if (local.status === 'writing' || local.status === 'processing') {
        job.status = 'failed'
        job.error = '素材仍在录制或处理中，暂不可推送。'
        this.jobs.set(job.jobId, job)
        this.emitTransfer(job, true)
        created.push(publicJob(job))
        continue
      }
      if (!local.file_path || local.file_exists === false || !fs.existsSync(local.file_path)) {
        job.status = 'failed'
        job.error = '本机素材文件不存在，无法推送。'
        this.jobs.set(job.jobId, job)
        this.emitTransfer(job, true)
        created.push(publicJob(job))
        continue
      }
      this.jobs.set(job.jobId, job)
      this.queue.push(job.jobId)
      this.emitTransfer(job, true)
      created.push(publicJob(job))
    }
    this.pumpQueue()
    return created
  }

  cancelTransfer(jobId: string): LanTransferJob | null {
    const job = this.jobs.get(jobId)
    if (!job) return null
    if (job.status === 'queued') {
      job.status = 'cancelled'
      this.queue = this.queue.filter(id => id !== jobId)
      this.emitTransfer(job, true)
      return publicJob(job)
    }
    if (job.status === 'running') {
      job.abort?.abort()
      job.status = 'cancelled'
      this.emitTransfer(job, true)
      if (job.direction === 'push' && job.pushSessionId) {
        void this.cancelPushSession(job).catch(() => undefined)
      }
    }
    return publicJob(job)
  }

  retryTransfer(jobId: string): LanTransferJob | null {
    const job = this.jobs.get(jobId)
    if (!job) return null
    if (job.status !== 'failed' && job.status !== 'cancelled') return publicJob(job)
    const active = this.findActiveTransfer(
      job.direction,
      job.peerId,
      job.assetId,
      job.targetDirectoryId,
    )
    if (active) return publicJob(active)
    job.status = 'queued'
    job.error = undefined
    job.speedBps = 0
    this.queue.push(job.jobId)
    this.emitTransfer(job, true)
    this.pumpQueue()
    return publicJob(job)
  }

  clearFinishedTransfers(): LanTransferJob[] {
    for (const [id, job] of this.jobs) {
      if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'failed') {
        this.jobs.delete(id)
      }
    }
    return this.listTransfers()
  }

  async getLocalSharingConfig(): Promise<LanSharingConfigPublic> {
    return this.localJson<LanSharingConfigPublic>('api/recorder/lan/config')
  }

  async updateLocalSharingConfig(patch: {
    enabled?: boolean
    device_name?: string
    allow_remote_manage?: boolean
  }): Promise<LanSharingConfigPublic> {
    const result = await this.localJson<LanSharingConfigPublic>('api/recorder/lan/config', {
      method: 'POST',
      body: JSON.stringify(patch),
    })
    await this.syncPublishState()
    return result
  }

  async rotateLocalPairingCode(): Promise<LanSharingConfigPublic> {
    return this.localJson<LanSharingConfigPublic>('api/recorder/lan/pairing-code/rotate', {
      method: 'POST',
      body: '{}',
    })
  }

  async revokeLocalClients(payload: {
    client_id?: string
    all?: boolean
  }): Promise<LanSharingConfigPublic> {
    return this.localJson<LanSharingConfigPublic>('api/recorder/lan/clients/revoke', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  }

  async setLocalClientPermission(payload: {
    client_id: string
    permission: LanClientPermission
  }): Promise<LanSharingConfigPublic> {
    return this.localJson<LanSharingConfigPublic>('api/recorder/lan/clients/permission', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  }

  private jobStatus(job: InternalJob): LanTransferStatus {
    return job.status
  }

  private findActiveTransfer(
    direction: LanTransferDirection,
    peerId: string,
    assetId: string,
    targetDirectoryId: string,
  ): InternalJob | undefined {
    return [...this.jobs.values()].find(
      job =>
        job.direction === direction &&
        job.peerId === peerId &&
        job.assetId === assetId &&
        job.targetDirectoryId === targetDirectoryId &&
        (job.status === 'queued' || job.status === 'running'),
    )
  }

  private createJob(
    peer: InternalPeer,
    asset: LanRemoteAsset,
    targetDirectoryId: string,
    direction: LanTransferDirection = 'pull',
  ): InternalJob {
    return {
      jobId: randomUUID(),
      direction,
      peerId: peer.id,
      peerName: peer.deviceName,
      assetId: asset.id,
      title: asset.title || asset.anchor_name || asset.id,
      status: 'queued',
      bytesDownloaded: 0,
      bytesTransferred: 0,
      totalBytes: asset.size_bytes || 0,
      speedBps: 0,
      targetDirectoryId,
      lastEmitAt: 0,
      lastBytes: 0,
      lastSpeedAt: this.now(),
    }
  }

  private createPushJob(
    peer: InternalPeer,
    asset: LanLocalAssetSnapshot,
    targetDirectoryId: string,
  ): InternalJob {
    return {
      jobId: randomUUID(),
      direction: 'push',
      peerId: peer.id,
      peerName: peer.deviceName,
      assetId: asset.id,
      title: asset.title || asset.anchor_name || asset.id,
      status: 'queued',
      bytesDownloaded: 0,
      bytesTransferred: 0,
      totalBytes: asset.size_bytes || 0,
      speedBps: 0,
      targetDirectoryId,
      lastEmitAt: 0,
      lastBytes: 0,
      lastSpeedAt: this.now(),
    }
  }

  private async requireLocalAsset(assetId: string): Promise<LanLocalAssetSnapshot> {
    if (!this.deps.getLocalAsset) throw new Error('本机素材接口不可用。')
    const asset = await this.deps.getLocalAsset(assetId)
    if (!asset) throw new Error('找不到本机素材。')
    return asset
  }

  private pumpQueue(): void {
    while (this.running < LAN_TRANSFER_CONCURRENCY && this.queue.length > 0) {
      const jobId = this.queue.shift()
      if (!jobId) break
      const job = this.jobs.get(jobId)
      if (!job) continue
      if (job.status !== 'queued') continue
      this.running += 1
      void this.runJob(job).finally(() => {
        this.running -= 1
        this.pumpQueue()
      })
    }
  }

  private async runJob(job: InternalJob): Promise<void> {
    job.status = 'running'
    job.abort = new AbortController()
    this.emitTransfer(job, true)
    try {
      if (job.direction === 'push') {
        await this.runPushJob(job)
        return
      }
      const peer = this.requirePeer(job.peerId)
      const token = this.requireToken(peer)
      const directories = await this.deps.listLocalDirectories()
      const target = directories.find(item => item.id === job.targetDirectoryId)
      if (!target?.path) throw new Error('找不到目标本机素材目录。')
      fs.mkdirSync(target.path, { recursive: true })
      const remote = await this.getPeerAssets(job.peerId)
      const asset = remote.assets.find(item => item.id === job.assetId)
      if (!asset) throw new Error('远程素材已不存在。')
      if (asset.status === 'writing') throw new Error('素材仍在录制写入中，暂不可复制。')
      const ext = asset.media_ext || asset.container || 'mp4'
      const peerShort =
        (peer.deviceId || peer.id).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'peer'
      const partPath = path.join(target.path, `.oba-pull-${peerShort}-${asset.id}.oba.part`)
      await this.downloadWithResume({
        url: `http://${peer.host}:${peer.port}/api/lan/media/${asset.id}`,
        token,
        partPath,
        job,
      })
      if (this.jobStatus(job) === 'cancelled') return
      const finalName = `${sanitizeFileStem(asset.title || asset.anchor_name || asset.id)}.${ext}`
      const finalPath = uniqueDestinationPath(target.path, finalName)
      fs.renameSync(partPath, finalPath)
      const registered = await this.deps.registerPulled({
        file_path: finalPath,
        directory_id: job.targetDirectoryId,
        title: asset.title,
        anchor_name: asset.anchor_name,
        platform: asset.platform,
        starred: asset.starred,
        tags: asset.tags,
        note: asset.note,
      })
      if (!registered.ok) throw new Error(registered.error || '登记拉取素材失败。')
      job.status = 'completed'
      job.bytesTransferred = job.totalBytes || job.bytesTransferred
      job.bytesDownloaded = job.bytesTransferred
      job.speedBps = 0
      this.emitTransfer(job, true)
    } catch (error) {
      if (
        this.jobStatus(job) === 'cancelled' ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        job.status = 'cancelled'
        job.speedBps = 0
        this.emitTransfer(job, true)
        if (job.direction === 'push') {
          await this.cancelPushSession(job).catch(() => undefined)
        }
        return
      }
      job.status = 'failed'
      job.speedBps = 0
      job.error = error instanceof Error ? error.message : String(error)
      this.emitTransfer(job, true)
    }
  }

  private async runPushJob(job: InternalJob): Promise<void> {
    const peer = this.requirePeer(job.peerId)
    const token = this.requireToken(peer)
    const local = await this.requireLocalAsset(job.assetId)
    if (local.status === 'writing' || local.status === 'processing') {
      throw new Error('素材仍在录制或处理中，暂不可推送。')
    }
    if (!local.file_path || !fs.existsSync(local.file_path)) {
      throw new Error('本机素材文件不存在，无法推送。')
    }
    const remote = await this.getPeerAssets(job.peerId)
    if (!remote.can_manage) throw new Error('对方尚未授权本机进行远端管理与推送。')
    const stat = fs.statSync(local.file_path)
    job.totalBytes = stat.size
    const filename =
      local.file_name ||
      path.basename(local.file_path) ||
      `${sanitizeFileStem(local.title || local.anchor_name || local.id)}.mp4`
    await this.uploadWithResume({
      peer,
      token,
      filePath: local.file_path,
      filename,
      totalBytes: stat.size,
      targetDirectoryId: job.targetDirectoryId,
      metadata: {
        title: local.title,
        anchor_name: local.anchor_name,
        platform: local.platform,
        starred: local.starred,
        tags: local.tags,
        note: local.note,
      },
      job,
    })
    if (this.jobStatus(job) === 'cancelled') {
      await this.cancelPushSession(job).catch(() => undefined)
      return
    }
    job.status = 'completed'
    job.bytesTransferred = job.totalBytes || job.bytesTransferred
    job.bytesDownloaded = job.bytesTransferred
    job.speedBps = 0
    job.pushSessionId = undefined
    this.emitTransfer(job, true)
  }

  async uploadWithResume(options: {
    peer: { host: string; port: number }
    token: string
    filePath: string
    filename: string
    totalBytes: number
    targetDirectoryId?: string
    metadata?: Record<string, unknown>
    job?: InternalJob
    signal?: AbortSignal
  }): Promise<void> {
    const signal = options.signal ?? options.job?.abort?.signal
    let sessionId = options.job?.pushSessionId || ''
    let offset = 0
    let chunkSize = LAN_PUSH_CHUNK_SIZE
    let commitRecoveries = 0
    const resetUploadState = () => {
      sessionId = ''
      offset = 0
      if (options.job) {
        options.job.pushSessionId = undefined
        options.job.bytesTransferred = 0
        options.job.bytesDownloaded = 0
      }
    }
    const ensureSession = async () => {
      if (sessionId) {
        offset = options.job?.bytesTransferred || offset
        return
      }
      const init = await this.initPushSession(options, signal)
      sessionId = init.session_id
      offset = init.uploaded_bytes
      chunkSize = init.chunk_size || LAN_PUSH_CHUNK_SIZE
      if (options.job) options.job.pushSessionId = sessionId
    }
    await ensureSession()
    if (options.job) {
      options.job.bytesTransferred = offset
      options.job.bytesDownloaded = offset
      options.job.totalBytes = options.totalBytes
    }
    const handle = this.fetchFnInjected ? fs.openSync(options.filePath, 'r') : -1
    try {
      while (true) {
        while (offset < options.totalBytes) {
          if (signal?.aborted) {
            const abortError = new Error('Aborted')
            abortError.name = 'AbortError'
            throw abortError
          }
          const length = Math.min(chunkSize, options.totalBytes - offset)
          let put: { status: number; uploaded_bytes: number; error?: string }
          if (this.fetchFnInjected) {
            const chunk = Buffer.alloc(length)
            fs.readSync(handle, chunk, 0, length, offset)
            put = await this.putPushChunk({
              peer: options.peer,
              token: options.token,
              sessionId,
              offset,
              chunk,
              signal,
            })
          } else {
            put = await this.putPushChunkNative({
              peer: options.peer,
              token: options.token,
              sessionId,
              filePath: options.filePath,
              offset,
              length,
              signal,
              job: options.job,
            })
          }
          if (put.status === 404) {
            resetUploadState()
            await ensureSession()
            continue
          }
          if (put.status === 409) {
            offset = put.uploaded_bytes
            if (options.job) {
              options.job.bytesTransferred = offset
              options.job.bytesDownloaded = offset
            }
            continue
          }
          if (put.status < 200 || put.status >= 300) {
            throw new Error(put.error || `推送分片失败（HTTP ${put.status}）。`)
          }
          offset = put.uploaded_bytes
          if (options.job) {
            options.job.bytesTransferred = offset
            options.job.bytesDownloaded = offset
            this.updateSpeed(options.job)
            this.emitTransfer(options.job, false)
          }
        }
        const commit = await this.fetchFn(
          `http://${options.peer.host}:${options.peer.port}/api/lan/push/${sessionId}/commit`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${options.token}`,
              'Content-Type': 'application/json',
            },
            body: '{}',
            signal,
          },
        )
        const commitBody = (await commit.json().catch(() => ({}))) as {
          ok?: boolean
          error?: string
        }
        if (commit.status === 404 && commitRecoveries < 1) {
          commitRecoveries += 1
          resetUploadState()
          await ensureSession()
          if (options.job) {
            options.job.bytesTransferred = offset
            options.job.bytesDownloaded = offset
          }
          continue
        }
        if (!commit.ok) {
          throw new Error(commitBody.error || `提交推送失败（HTTP ${commit.status}）。`)
        }
        return
      }
    } finally {
      if (handle >= 0) fs.closeSync(handle)
    }
  }

  private async initPushSession(
    options: {
      peer: { host: string; port: number }
      token: string
      filename: string
      totalBytes: number
      targetDirectoryId?: string
      metadata?: Record<string, unknown>
    },
    signal?: AbortSignal,
  ): Promise<{ session_id: string; uploaded_bytes: number; chunk_size: number }> {
    const response = await this.fetchFn(
      `http://${options.peer.host}:${options.peer.port}/api/lan/push/init`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          filename: options.filename,
          total_bytes: options.totalBytes,
          target_directory_id: options.targetDirectoryId,
          metadata: options.metadata,
        }),
        signal,
      },
    )
    const body = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      session_id?: string
      uploaded_bytes?: number
      chunk_size?: number
      error?: string
    }
    if (!response.ok || !body.session_id) {
      throw new Error(body.error || `初始化推送失败（HTTP ${response.status}）。`)
    }
    const advertised = Number(body.chunk_size || LAN_PUSH_CHUNK_SIZE)
    return {
      session_id: body.session_id,
      uploaded_bytes: Number(body.uploaded_bytes || 0),
      chunk_size: advertised > 0 ? Math.min(LAN_PUSH_CHUNK_SIZE, advertised) : LAN_PUSH_CHUNK_SIZE,
    }
  }

  private async putPushChunk(options: {
    peer: { host: string; port: number }
    token: string
    sessionId: string
    offset: number
    chunk: Buffer
    signal?: AbortSignal
  }): Promise<{ status: number; uploaded_bytes: number; error?: string }> {
    const response = await this.fetchFn(
      `http://${options.peer.host}:${options.peer.port}/api/lan/push/${options.sessionId}/chunk`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${options.token}`,
          'Content-Type': 'application/octet-stream',
          'X-Upload-Offset': String(options.offset),
        },
        body: new Uint8Array(options.chunk),
        signal: options.signal,
      },
    )
    const body = (await response.json().catch(() => ({}))) as {
      uploaded_bytes?: number
      error?: string
    }
    return {
      status: response.status,
      uploaded_bytes: Number(body.uploaded_bytes || 0),
      error: body.error,
    }
  }

  private async putPushChunkNative(options: {
    peer: { host: string; port: number }
    token: string
    sessionId: string
    filePath: string
    offset: number
    length: number
    signal?: AbortSignal
    job?: InternalJob
  }): Promise<{ status: number; uploaded_bytes: number; error?: string }> {
    const url = `http://${options.peer.host}:${options.peer.port}/api/lan/push/${options.sessionId}/chunk`
    const source = fs.createReadStream(options.filePath, {
      start: options.offset,
      end: options.offset + options.length - 1,
      highWaterMark: LAN_IO_HIGH_WATER_MARK,
    })
    let sent = 0
    const counter = new Transform({
      highWaterMark: LAN_IO_HIGH_WATER_MARK,
      transform: (chunk, _encoding, callback) => {
        sent += chunk.length
        if (options.job) {
          options.job.bytesTransferred = options.offset + sent
          options.job.bytesDownloaded = options.job.bytesTransferred
          this.updateSpeed(options.job)
          this.emitTransfer(options.job, false)
        }
        callback(null, chunk)
      },
    })
    try {
      const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const parsed = new URL(url)
        const requestOptions: http.RequestOptions & { highWaterMark?: number } = {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port,
          path: `${parsed.pathname}${parsed.search}`,
          method: 'PUT',
          highWaterMark: LAN_IO_HIGH_WATER_MARK,
          headers: {
            Authorization: `Bearer ${options.token}`,
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(options.length),
            'X-Upload-Offset': String(options.offset),
          },
          agent: this.httpAgent ?? undefined,
        }
        const req = http.request(requestOptions, res => {
          res.socket?.setNoDelay(true)
          resolve(res)
        })
        req.on('socket', socket => {
          socket.setNoDelay(true)
        })
        let settled = false
        const fail = (error: Error) => {
          if (settled) return
          settled = true
          req.destroy()
          reject(error)
        }
        req.on('error', fail)
        const onAbort = () => {
          const abortError = new Error('Aborted')
          abortError.name = 'AbortError'
          fail(abortError)
        }
        if (options.signal) {
          if (options.signal.aborted) {
            onAbort()
            return
          }
          options.signal.addEventListener('abort', onAbort, { once: true })
          req.on('close', () => options.signal?.removeEventListener('abort', onAbort))
        }
        void pipeline(source, counter, req).catch(error =>
          fail(error instanceof Error ? error : new Error(String(error))),
        )
        req.on('response', () => {
          settled = true
        })
      })
      const raw = await this.readNativeBody(response)
      const body = JSON.parse(raw || '{}') as { uploaded_bytes?: number; error?: string }
      return {
        status: response.statusCode || 0,
        uploaded_bytes: Number(body.uploaded_bytes || 0),
        error: body.error,
      }
    } catch (error) {
      source.destroy()
      counter.destroy()
      throw error
    }
  }

  private async cancelPushSession(job: InternalJob): Promise<void> {
    if (!job.pushSessionId) return
    try {
      const peer = this.requirePeer(job.peerId)
      const token = this.requireToken(peer)
      await this.fetchFn(`http://${peer.host}:${peer.port}/api/lan/push/${job.pushSessionId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      })
    } finally {
      job.pushSessionId = undefined
    }
  }

  async downloadWithResume(options: {
    url: string
    token: string
    partPath: string
    job?: InternalJob
    signal?: AbortSignal
  }): Promise<void> {
    if (!this.fetchFnInjected) {
      await this.downloadWithNativeHttp(options)
      return
    }
    await this.downloadWithFetch(options)
  }

  private applyDownloadPlan(
    options: { partPath: string; job?: InternalJob },
    existing: number,
    status: number,
    totalHeader: string | null,
    contentLength: number,
  ): 'append' | 'restart' {
    const plan = planRangeResume(existing, status)
    if (plan === 'fail') {
      throw new Error(`下载失败（HTTP ${status}）。`)
    }
    if (options.job) {
      if (totalHeader) {
        const match = /\/(\d+)\s*$/.exec(totalHeader)
        if (match) options.job.totalBytes = Number(match[1])
      } else if (plan === 'restart') {
        options.job.totalBytes = contentLength
      } else {
        options.job.totalBytes = existing + contentLength
      }
      options.job.bytesTransferred = plan === 'append' ? existing : 0
      options.job.bytesDownloaded = options.job.bytesTransferred
    }
    if (plan === 'restart' && existing > 0) {
      fs.writeFileSync(options.partPath, Buffer.alloc(0))
    }
    return plan
  }

  private noteDownloadedBytes(job: InternalJob | undefined, byteLength: number): void {
    if (!job) return
    job.bytesTransferred += byteLength
    job.bytesDownloaded = job.bytesTransferred
    this.updateSpeed(job)
    this.emitTransfer(job, false)
  }

  private async downloadWithNativeHttp(options: {
    url: string
    token: string
    partPath: string
    job?: InternalJob
    signal?: AbortSignal
  }): Promise<void> {
    const existing = fs.existsSync(options.partPath) ? fs.statSync(options.partPath).size : 0
    const headers: Record<string, string> = { Authorization: `Bearer ${options.token}` }
    if (existing > 0) headers.Range = `bytes=${existing}-`
    const signal = options.signal ?? options.job?.abort?.signal
    const response = await this.requestNative(options.url, { headers, signal })
    let plan: 'append' | 'restart'
    try {
      plan = this.applyDownloadPlan(
        options,
        existing,
        response.statusCode || 0,
        response.headers['content-range'] ? String(response.headers['content-range']) : null,
        Number(response.headers['content-length'] || 0),
      )
    } catch (error) {
      response.resume()
      throw error
    }
    const file = fs.createWriteStream(options.partPath, {
      flags: plan === 'append' ? 'a' : 'w',
      highWaterMark: LAN_IO_HIGH_WATER_MARK,
    })
    const counter = new Transform({
      highWaterMark: LAN_IO_HIGH_WATER_MARK,
      transform: (chunk, _encoding, callback) => {
        this.noteDownloadedBytes(options.job, chunk.length)
        callback(null, chunk)
      },
    })
    const onAbort = () => {
      response.destroy()
      file.destroy()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await pipeline(response, counter, file)
    } catch (error) {
      if (signal?.aborted) {
        const abortError = new Error('Aborted')
        abortError.name = 'AbortError'
        throw abortError
      }
      throw error
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private async downloadWithFetch(options: {
    url: string
    token: string
    partPath: string
    job?: InternalJob
    signal?: AbortSignal
  }): Promise<void> {
    const existing = fs.existsSync(options.partPath) ? fs.statSync(options.partPath).size : 0
    const headers: Record<string, string> = { Authorization: `Bearer ${options.token}` }
    if (existing > 0) headers.Range = `bytes=${existing}-`
    const response = await this.fetchFn(options.url, {
      headers,
      signal: options.signal ?? options.job?.abort?.signal,
    })
    if (!response.body) throw new Error('远程素材没有返回内容。')
    const plan = this.applyDownloadPlan(
      options,
      existing,
      response.status,
      response.headers.get('content-range'),
      Number(response.headers.get('content-length') || 0),
    )
    const file = fs.createWriteStream(options.partPath, {
      flags: plan === 'append' ? 'a' : 'w',
      highWaterMark: LAN_IO_HIGH_WATER_MARK,
    })
    try {
      const reader = response.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        if (!file.write(buf)) await once(file, 'drain')
        this.noteDownloadedBytes(options.job, buf.byteLength)
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        file.end((err: Error | null | undefined) => (err ? reject(err) : resolve()))
      })
    }
  }

  private requestNative(
    url: string,
    options: {
      method?: string
      headers?: Record<string, string>
      signal?: AbortSignal
    },
  ): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(url)
      const requestOptions: http.RequestOptions & { highWaterMark?: number } = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method || 'GET',
        highWaterMark: LAN_IO_HIGH_WATER_MARK,
        headers: options.headers,
        agent: this.httpAgent ?? undefined,
      }
      const req = http.request(requestOptions, res => {
        res.socket?.setNoDelay(true)
        resolve(res)
      })
      req.on('socket', socket => {
        socket.setNoDelay(true)
      })
      const fail = (error: Error) => {
        req.destroy()
        reject(error)
      }
      req.on('error', fail)
      const onAbort = () => {
        const abortError = new Error('Aborted')
        abortError.name = 'AbortError'
        fail(abortError)
      }
      if (options.signal) {
        if (options.signal.aborted) {
          onAbort()
          return
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
        req.on('close', () => options.signal?.removeEventListener('abort', onAbort))
      }
      req.end()
    })
  }

  private readNativeBody(response: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      response.on('error', reject)
    })
  }

  private updateSpeed(job: InternalJob): void {
    const now = this.now()
    const elapsed = Math.max(1, now - job.lastSpeedAt)
    if (elapsed >= 400) {
      job.speedBps = Math.round(((job.bytesTransferred - job.lastBytes) * 1000) / elapsed)
      job.lastBytes = job.bytesDownloaded
      job.lastSpeedAt = now
    }
  }

  private withAbsoluteUrls(
    peer: InternalPeer,
    token: string,
    asset: LanRemoteAsset,
  ): LanRemoteAsset {
    const base = `http://${peer.host}:${peer.port}`
    const withToken = (rel: string) => {
      if (!rel) return ''
      const url = rel.startsWith('http') ? rel : `${base}${rel}`
      return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
    }
    return {
      ...asset,
      lan_thumb_url: withToken(asset.lan_thumb_url),
      lan_media_url: withToken(asset.lan_media_url),
      lan_preview_url: withToken(asset.lan_preview_url),
      thumb_url: withToken(asset.lan_thumb_url),
      media_url: withToken(asset.lan_media_url),
      preview_url: withToken(asset.lan_preview_url),
    }
  }

  private async localJson<T>(apiPath: string, init?: RequestInit): Promise<T> {
    const base = this.deps.getLocalBaseUrl()
    if (!base) throw new Error('本地录制服务未运行。')
    const response = await this.fetchFn(`${base}${apiPath.replace(/^\//, '')}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    })
    const body = (await response.json().catch(() => ({}))) as T & { error?: string }
    if (!response.ok) throw new Error(body.error || `本地服务返回 HTTP ${response.status}。`)
    return body
  }

  private async syncPublishState(): Promise<void> {
    try {
      const config = await this.getLocalSharingConfig()
      this.localDeviceId = config.device_id
      if (config.enabled) this.publish(config)
      else this.unpublish()
    } catch {
      this.unpublish()
    }
  }

  private publish(config: LanSharingConfigPublic): void {
    const key = `${config.device_id}:${config.device_name}:${config.port}`
    if (this.published && this.publishedKey === key) return
    this.unpublish()
    const bonjour = this.ensureBonjour()
    if (!bonjour) return
    this.published = bonjour.publish({
      name: config.device_name || 'OBA Live',
      type: 'obalive',
      protocol: 'tcp',
      port: config.port,
      txt: {
        v: String(LAN_PROTOCOL_VERSION),
        deviceId: config.device_id,
        deviceName: config.device_name,
        port: String(config.port),
      },
    })
    this.publishedKey = key
  }

  private unpublish(): void {
    try {
      this.published?.stop?.()
    } catch {}
    this.published = null
    this.publishedKey = ''
    try {
      this.bonjour?.unpublishAll()
    } catch {}
  }

  private startBrowser(): void {
    const bonjour = this.ensureBonjour()
    if (!bonjour) return
    const browser = bonjour.find({ type: 'obalive', protocol: 'tcp' })
    const onUp = (service: BonjourServiceRecord) => {
      this.handleDiscoveredService(service)
    }
    browser.on('up', onUp)
    browser.on('txt-update', onUp)
    browser.on('down', service => {
      const deviceId = txtValue(service.txt, 'deviceId')
      const peer = [...this.peers.values()].find(
        item => item.deviceId && item.deviceId === deviceId,
      )
      if (peer && peer.source === 'mdns' && !this.store.manuals.some(item => item.id === peer.id)) {
        peer.online = false
        this.emitPeers()
      }
    })
    this.browserStop = () => {
      try {
        browser.stop()
      } catch {}
    }
  }

  private handleDiscoveredService(service: BonjourServiceRecord): void {
    const deviceId = txtValue(service.txt, 'deviceId')
    if (deviceId && deviceId === this.localDeviceId) return
    const addresses: string[] = []
    if (service.referer?.address) addresses.push(service.referer.address)
    if (service.addresses?.length) addresses.push(...service.addresses)
    const host = pickLanIPv4(addresses) || service.referer?.address || ''
    if (!host) return
    const port = Number(txtValue(service.txt, 'port') || service.port || 5000)
    const id = deviceId || `mdns:${host}:${port}`
    this.upsertPeer({
      id,
      host,
      port,
      deviceId,
      deviceName: txtValue(service.txt, 'deviceName') || service.name || host,
      online: true,
      source: 'mdns',
      lastSeenAt: this.now(),
    })
    const peer = this.peers.get(id)
    if (peer) void this.pingPeer(peer).then(() => this.emitPeers())
    else this.emitPeers()
  }

  private restoreManualPeers(): void {
    for (const manual of this.store.manuals) {
      this.upsertPeer({
        id: manual.id,
        host: manual.host,
        port: manual.port,
        deviceId: manual.deviceId || '',
        deviceName: manual.deviceName || manual.host,
        online: false,
        source: 'manual',
        lastSeenAt: 0,
      })
    }
  }

  private upsertPeer(next: InternalPeer): void {
    const duplicate = [...this.peers.values()].find(peer => {
      if (peer.id === next.id) return true
      if (next.deviceId && peer.deviceId && peer.deviceId === next.deviceId) return true
      return peer.host === next.host && peer.port === next.port
    })
    if (!duplicate) {
      this.peers.set(next.id, next)
      return
    }
    const merged: InternalPeer = {
      ...duplicate,
      ...next,
      id: next.deviceId || duplicate.deviceId || duplicate.id,
      source: duplicate.source === 'manual' || next.source === 'manual' ? 'manual' : next.source,
      online: next.online || duplicate.online,
    }
    if (duplicate.id !== merged.id) this.peers.delete(duplicate.id)
    this.peers.set(merged.id, merged)
    if (
      duplicate.id !== merged.id &&
      this.store.paired[duplicate.id] &&
      !this.store.paired[merged.id]
    ) {
      this.store.paired[merged.id] = this.store.paired[duplicate.id]
      delete this.store.paired[duplicate.id]
      this.persistStore()
    }
  }

  private async pingPeer(peer: InternalPeer): Promise<void> {
    try {
      const ping = await this.pingHost(peer.host, peer.port)
      peer.online = true
      peer.lastSeenAt = this.now()
      if (ping.device_id) peer.deviceId = ping.device_id
      if (ping.device_name) peer.deviceName = ping.device_name
    } catch {
      peer.online = false
    }
  }

  private async pingHost(
    host: string,
    port: number,
  ): Promise<{ device_id: string; device_name: string }> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2500)
    try {
      const response = await this.fetchFn(`http://${host}:${port}/api/lan/ping`, {
        signal: controller.signal,
      })
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean
        device_id?: string
        device_name?: string
        error?: string
      }
      if (!response.ok || !body.ok) {
        throw new Error(body.error || '对方未开启局域网素材库共享。')
      }
      return {
        device_id: String(body.device_id || ''),
        device_name: String(body.device_name || host),
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private requirePeer(peerId: string): InternalPeer {
    const peer = this.peers.get(peerId)
    if (!peer) throw new Error('找不到该局域网设备。')
    return peer
  }

  private requireToken(peer: InternalPeer): string {
    const paired = this.store.paired[peer.deviceId] || this.store.paired[peer.id]
    if (!paired?.token) throw new Error('请先与该设备配对。')
    return paired.token
  }

  private toPublicPeer(peer: InternalPeer): LanPeerPublic {
    return {
      id: peer.id,
      host: peer.host,
      port: peer.port,
      deviceId: peer.deviceId,
      deviceName: peer.deviceName,
      online: peer.online,
      paired: Boolean(this.store.paired[peer.deviceId] || this.store.paired[peer.id]),
      source: peer.source,
      lastSeenAt: peer.lastSeenAt,
    }
  }

  private emitPeers(): void {
    this.deps.emitPeers?.(this.listPeers())
  }

  private emitTransfer(job: InternalJob, force: boolean): void {
    const now = this.now()
    if (!force && now - job.lastEmitAt < LAN_PROGRESS_THROTTLE_MS) return
    job.lastEmitAt = now
    this.deps.emitTransfer?.(publicJob(job))
  }

  private ensureBonjour(): BonjourInstance | null {
    if (this.bonjour) return this.bonjour
    if (this.deps.createBonjour) {
      this.bonjour = this.deps.createBonjour()
      return this.bonjour
    }
    try {
      this.bonjour = new Bonjour() as unknown as BonjourInstance
      return this.bonjour
    } catch {
      return null
    }
  }

  private loadStore(): PeerStoreFile {
    const fallback: PeerStoreFile = {
      clientId: randomUUID(),
      clientName: this.deps.clientName || os.hostname() || 'OBA 客户端',
      manuals: [],
      paired: {},
    }
    try {
      if (!fs.existsSync(this.deps.storePath)) {
        atomicWriteJson(this.deps.storePath, fallback)
        return fallback
      }
      const raw = JSON.parse(
        fs.readFileSync(this.deps.storePath, 'utf8') || '{}',
      ) as Partial<PeerStoreFile>
      const manuals: StoredManualPeer[] = []
      const seen = new Set<string>()
      for (const item of raw.manuals ?? []) {
        if (!item?.host || !item.port) continue
        const id = item.id || item.deviceId || `manual:${item.host}:${item.port}`
        const key = `${item.host}:${item.port}`
        if (seen.has(id) || seen.has(key)) continue
        seen.add(id)
        seen.add(key)
        manuals.push({
          id,
          host: item.host,
          port: Number(item.port),
          deviceId: item.deviceId,
          deviceName: item.deviceName,
        })
      }
      return {
        clientId: raw.clientId || fallback.clientId,
        clientName: raw.clientName || fallback.clientName,
        manuals,
        paired: raw.paired && typeof raw.paired === 'object' ? raw.paired : {},
      }
    } catch {
      atomicWriteJson(this.deps.storePath, fallback)
      return fallback
    }
  }

  private persistStore(): void {
    atomicWriteJson(this.deps.storePath, this.store)
  }
}
