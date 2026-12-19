import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { _electron } from 'playwright'

const execFileAsync = promisify(execFile)
const root = path.resolve(import.meta.dirname, '..')
const runtimeRoot = path.join(root, 'build', 'video-box-runtime')
const ffmpeg = path.join(runtimeRoot, '_internal', 'vendor', 'ffmpeg', 'bin', 'ffmpeg.exe')
const backendExe = path.join(runtimeRoot, 'video-box.exe')
const reportDir = path.join(root, 'test-results', 'recorder-development')
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'oba-recorder-e2e-'))
const results = []
const startedAt = new Date().toISOString()
const electronLaunchPreload = path.join(scratch, 'electron-e2e-preload.cjs')

let application
let page
let fixtureServer
let mockPushPlusServer
let flvBytes = Buffer.alloc(0)
const fixtureResponses = new Set()
const mockPushPlusSent = []

function log(message) {
  process.stdout.write(`${message}\n`)
}

async function eventually(check, label, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs
  let failure
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      failure = error
    }
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  throw new Error(`${label}${failure ? `: ${failure.message}` : ''}`)
}

async function step(name, action) {
  const started = Date.now()
  try {
    await action()
    results.push({ name, passed: true, durationMs: Date.now() - started })
    log(`PASS ${name}`)
  } catch (error) {
    results.push({ name, passed: false, durationMs: Date.now() - started, error: error.message })
    if (page && !page.isClosed()) {
      await page
        .screenshot({ path: path.join(reportDir, 'failure.png'), fullPage: true })
        .catch(() => {})
    }
    throw error
  }
}

async function buildFlvFixture() {
  return new Promise((resolve, reject) => {
    const chunks = []
    const proc = spawn(
      ffmpeg,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x180:rate=15:duration=3',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=3',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-g',
        '15',
        '-c:a',
        'aac',
        '-f',
        'flv',
        'pipe:1',
      ],
      { windowsHide: true },
    )
    proc.stdout.on('data', chunk => chunks.push(chunk))
    proc.once('error', reject)
    proc.once('close', code => {
      if (code === 0 && chunks.length > 0) resolve(Buffer.concat(chunks))
      else reject(new Error(`ffmpeg fixture failed with exit ${code}`))
    })
  })
}

async function buildMp4File(targetPath, durationSec = 2) {
  await fs.mkdir(path.dirname(targetPath), { recursive: true })
  await execFileAsync(
    ffmpeg,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc=size=320x180:rate=15:duration=${durationSec}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${durationSec}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-f',
      'mp4',
      targetPath,
    ],
    { windowsHide: true, timeout: 20000 },
  )
}

async function startFixtureServer() {
  flvBytes = await buildFlvFixture()
  const body = flvBytes.subarray(13)
  fixtureServer = http.createServer((req, res) => {
    if (!req.url?.startsWith('/live.flv')) {
      res.writeHead(404)
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'video/x-flv', 'Cache-Control': 'no-store' })
    res.write(flvBytes)
    fixtureResponses.add(res)
    const timer = setInterval(() => {
      if (!res.writableEnded) {
        res.write(body.subarray(0, 16384))
      }
    }, 150)
    res.once('close', () => {
      clearInterval(timer)
      fixtureResponses.delete(res)
    })
  })
  fixtureServer.listen(0, '127.0.0.1')
  await once(fixtureServer, 'listening')
  const addr = fixtureServer.address()
  return `http://127.0.0.1:${addr.port}/live.flv`
}

async function startMockPushPlusServer() {
  mockPushPlusServer = http.createServer((req, res) => {
    if (
      req.method !== 'POST' ||
      (!req.url?.startsWith('/send') && !req.url?.startsWith('/batchSend'))
    ) {
      res.writeHead(404)
      res.end()
      return
    }
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.once('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}')
        mockPushPlusSent.push({ path: req.url, ...parsed })
      } catch {}
      const payload = JSON.stringify({ code: 200, msg: 'ok', data: 'e2e-msg-id' })
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(payload)
    })
  })
  mockPushPlusServer.listen(0, '127.0.0.1')
  await once(mockPushPlusServer, 'listening')
  const addr = mockPushPlusServer.address()
  return `http://127.0.0.1:${addr.port}/send`
}

async function backendProcesses() {
  const escaped = backendExe.replaceAll("'", "''")
  const command = `$procs = @(Get-CimInstance Win32_Process -Filter "Name='video-box.exe'" | Where-Object { $_.ExecutablePath -eq '${escaped}' }); ConvertTo-Json -Compress -InputObject @($procs | Select-Object ProcessId)`
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', command], {
    windowsHide: true,
  })
  return JSON.parse(stdout.trim() || '[]')
}

async function verifyPlayableWithFfmpeg(filePath) {
  await execFileAsync(ffmpeg, ['-v', 'error', '-i', filePath, '-f', 'null', '-'], {
    windowsHide: true,
    timeout: 15000,
  })
}

async function setContentSize(width, height) {
  await application.evaluate(
    ({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows()[0]
      win.setContentSize(size.width, size.height)
    },
    { width, height },
  )
  await page.waitForTimeout(150)
}

async function assertNoHorizontalOverflow() {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }))
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `Horizontal overflow detected: ${JSON.stringify(metrics)}`,
  )
}

await fs.mkdir(reportDir, { recursive: true })
await fs.writeFile(
  electronLaunchPreload,
  `const { app } = require('electron')
const appendSwitch = app.commandLine.appendSwitch.bind(app.commandLine)
app.commandLine.appendSwitch = (name, value) =>
  appendSwitch(name, name === 'remote-debugging-port' ? '0' : value)
`,
)

const profileDir = path.join(scratch, 'profile-recorder')
await fs.mkdir(profileDir, { recursive: true })

try {
  const fixtureUrl = await startFixtureServer()
  const mockPushPlusUrl = await startMockPushPlusServer()

  await step('launch app and navigate to Recorder workspace', async () => {
    application = await _electron.launch({
      args: [
        '-r',
        electronLaunchPreload,
        path.join(root, 'dist-electron', 'main', 'index.js'),
        `--user-data-dir=${profileDir}`,
      ],
      cwd: root,
      env: { ...process.env, NODE_ENV: 'test', VIDEO_BOX_PUSHPLUS_URL: mockPushPlusUrl },
      timeout: 45000,
    })
    page = await application.firstWindow()
    page.setDefaultTimeout(20000)
    await page.getByRole('link', { name: '录制' }).click()
    await page.getByRole('heading', { name: '直播录制', exact: true }).waitFor({ state: 'visible' })
    await eventually(async () => {
      const logBarHeight = await page
        .getByTestId('global-logs')
        .evaluate(el => Math.round(el.getBoundingClientRect().height))
      return logBarHeight <= 44
    }, 'Expected compact global log bar height <= 44px')

    await page.getByTestId('recorder-settings-btn').click()
    const saveDirInput = page.locator('#save-dir-input')
    await saveDirInput.waitFor({ state: 'visible', timeout: 15000 })
    const initialDir = await saveDirInput.inputValue()
    assert.ok(initialDir.length > 0, 'Expected settings save_dir to load on fresh profile')
    await saveDirInput.fill(`${initialDir}-draft`)
    await page.waitForTimeout(2800)
    assert.equal(
      await saveDirInput.inputValue(),
      `${initialDir}-draft`,
      'Background poll must not wipe unsaved SettingsSheet edits',
    )
    await page.locator('[data-slot="sheet-content"]').getByRole('button', { name: 'Close' }).click()
    await page.locator('[data-slot="sheet-overlay"]').waitFor({ state: 'detached' })
  })

  await step('responsive viewports and dark mode render without overflow', async () => {
    for (const [w, h] of [
      [1280, 800],
      [1366, 768],
      [1024, 768],
    ]) {
      await setContentSize(w, h)
      await assertNoHorizontalOverflow()
      await page.screenshot({ path: path.join(reportDir, `recorder-${w}x${h}.png`) })
    }
    await setContentSize(1280, 800)
    await page.evaluate(() => document.documentElement.classList.add('dark'))
    await page.waitForTimeout(150)
    await assertNoHorizontalOverflow()
    await page.screenshot({ path: path.join(reportDir, 'recorder-dark-1280.png') })
    await page.evaluate(() => document.documentElement.classList.remove('dark'))
    await page.waitForTimeout(100)
  })

  await step('configure settings and shared masked platform cookie', async () => {
    const settingsRes = await page.evaluate(() =>
      window.ipcRenderer.invoke('tasks:recorder:updateSettings', {
        format: 'ts',
        auto_remux_mp4: true,
        delete_raw_after_remux: true,
        generate_subtitles: true,
        folder_by_platform: false,
        folder_by_author: false,
      }),
    )
    assert.equal(settingsRes.serviceRunning, true)
    assert.equal(settingsRes.data.settings.generate_subtitles, true)

    const cookieRes = await page.evaluate(() =>
      window.ipcRenderer.invoke('tasks:recorder:updateCookies', {
        updates: { 抖音直播: 'SUPER_SECRET_COOKIE_E2E' },
      }),
    )
    assert.equal(cookieRes.ok, true)
    assert.equal(cookieRes.shared_cookies.抖音直播, true)

    const rawStatusRes = await fetch('http://127.0.0.1:5000/api/recorder/status')
    const rawText = await rawStatusRes.text()
    assert.equal(rawText.includes('SUPER_SECRET_COOKIE_E2E'), false)
  })

  let activeAssetId = ''
  await step(
    'auto monitoring starts live capture via UI and rejects delete while busy (409)',
    async () => {
      await page.getByTestId('recorder-add-input').fill(fixtureUrl)
      await page.getByTestId('recorder-add-btn').click()

      await page.getByTestId('recorder-auto-monitor-badge').waitFor({ state: 'visible' })

      await eventually(async () => {
        const res = await fetch('http://127.0.0.1:5000/api/recorder/status')
        const snap = await res.json()
        const task = snap.tasks[0]
        if (task?.state === 'recording' && task.bytes_written > 0 && task.active_asset_id) {
          activeAssetId = task.active_asset_id
          return true
        }
        return false
      }, 'auto monitoring failed to start live recording and capture bytes')

      const sidebarDot = page.locator('aside a[href="#/recorder"] [role="status"]')
      await sidebarDot.waitFor({ state: 'visible' })
      await eventually(
        async () => {
          const dotClass = await sidebarDot.getAttribute('class')
          return Boolean(dotClass?.includes('bg-emerald-500'))
        },
        'Expected green recording indicator in sidebar',
        10000,
      )

      await page.screenshot({ path: path.join(reportDir, 'recorder-recording-1280.png') })

      const delRes = await fetch('http://127.0.0.1:5000/api/recorder/assets/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: activeAssetId, mode: 'permanent' }),
      })
      assert.equal(delRes.status, 409)
    },
  )

  await step(
    'room notes stay searchable during recording and preserve product/commission pairs',
    async () => {
      const note = [
        '视频号有链接：',
        '生猪舌头：59.9/5斤',
        '佣金12.5-13/单',
        '卤肥肠：69.9/6斤',
        '佣金7.5-8/单',
        '卤猪舌：59.9/3斤',
        '佣金：13/单',
      ].join('\n')
      const openNote = page.locator('[data-testid^="room-note-btn-"]').first()
      const editor = page.getByTestId('room-note-input')
      const search = page.getByTestId('monitor-search')
      const matches = page.getByTestId('room-note-matches')
      await openNote.click()
      await page.getByTestId('room-note-insert-template').click()
      assert.match(await editor.inputValue(), /佣金/)
      await editor.fill(note)
      await page.waitForTimeout(2800)
      assert.equal(await editor.inputValue(), note)
      await page.screenshot({ path: path.join(reportDir, 'room-note-editor.png') })
      await editor.press('Control+Enter')
      await editor.waitFor({ state: 'detached' })
      await page.getByTestId('room-note-sheet').waitFor({ state: 'detached' })
      const snap = await (await fetch('http://127.0.0.1:5000/api/recorder/status')).json()
      assert.equal(snap.tasks[0].room_note, note)
      assert.equal(snap.tasks[0].active_asset_id, activeAssetId)
      assert.ok(!JSON.stringify([snap.logs, snap.events]).includes('卤肥肠'))
      await search.fill('卤肥肠')
      await matches.waitFor()
      assert.equal(await matches.locator('mark').textContent(), '卤肥肠')
      assert.match(await matches.innerText(), /佣金7\.5-8\/单/)
      await page.screenshot({ path: path.join(reportDir, 'room-note-search.png') })
      await search.fill('猪舌 3斤')
      await matches.getByText(/佣金：13\/单/).waitFor()
      assert.doesNotMatch(await matches.innerText(), /生猪舌头/)
      await search.fill('佣金')
      await matches.getByRole('button', { name: /展开其余/ }).click()
      assert.equal(await matches.locator('mark').count(), 3)
      await search.fill('')
      await openNote.click()
      await editor.fill('未保存的改动')
      await editor.press('Escape')
      await page.getByTestId('room-note-discard').click()
      await editor.waitFor({ state: 'detached' })
      await openNote.click()
      await eventually(
        async () => (await editor.inputValue()) === note,
        'Discard lost the saved note',
      )
      await editor.press('Escape')
      await editor.waitFor({ state: 'detached' })
    },
  )

  let readyAsset
  await step(
    'stop recording triggers lossless TS->MP4 remux and publishes to Asset Library',
    async () => {
      await page.getByRole('button', { name: '停止录制' }).first().click()

      readyAsset = await eventually(async () => {
        const res = await fetch('http://127.0.0.1:5000/api/recorder/assets')
        const body = await res.json()
        const found = body.assets?.[0]
        if (found && found.status === 'ready' && found.container === 'mp4' && !found.raw_path) {
          return found
        }
        return false
      }, 'auto TS->MP4 remux did not finish cleanly')

      await verifyPlayableWithFfmpeg(readyAsset.file_path)

      await page.getByTestId('recorder-tab-assets').click()
      const card = page.getByTestId(`asset-card-${readyAsset.id}`)
      await card.waitFor({ state: 'visible' })
      await eventually(async () => {
        const text = await card.textContent()
        return Boolean(text?.includes('MP4'))
      }, 'asset card did not refresh to MP4 after remux')
      await page.screenshot({ path: path.join(reportDir, 'recorder-assets-1280.png') })
    },
  )

  await step(
    'media Range 206, thumbnail JPEG, subtitles, Quick Trim, and foreign Host 403',
    async () => {
      const thumbUrl = `http://127.0.0.1:5000${readyAsset.thumb_url}`
      const thumbRes = await fetch(thumbUrl)
      assert.equal(thumbRes.status, 200)
      assert.ok((await thumbRes.arrayBuffer()).byteLength > 100)

      const rangeRes = await fetch(`http://127.0.0.1:5000${readyAsset.media_url}`, {
        headers: { Range: 'bytes=0-1023' },
      })
      assert.equal(rangeRes.status, 206)
      assert.equal((await rangeRes.arrayBuffer()).byteLength, 1024)

      const subRes = await fetch(
        `http://127.0.0.1:5000/api/recorder/assets/${readyAsset.id}/subtitles`,
      )
      const subs = await subRes.json()
      assert.ok(subs.cues.length >= 1, 'Expected at least 1 SRT subtitle cue')

      await page
        .getByTestId(`asset-card-${readyAsset.id}`)
        .getByRole('button', { name: `打开预览 ${readyAsset.title || readyAsset.anchor_name}` })
        .click({ force: true })

      await page.getByTestId('trim-start-input').waitFor({ state: 'visible' })
      await page.getByTestId('set-cover-btn').click()
      await page.waitForTimeout(550)
      await page.screenshot({ path: path.join(reportDir, 'recorder-inspector-1280.png') })

      await page.getByTestId('trim-start-input').fill('00:00:00.0')
      await page.getByTestId('trim-end-input').fill('00:00:01.2')
      await page.getByTestId('trim-title-input').fill('E2E快剪片段')
      await page.getByTestId('trim-submit-btn').click()

      const clipAsset = await eventually(async () => {
        const res = await fetch('http://127.0.0.1:5000/api/recorder/assets')
        const body = await res.json()
        return body.assets.find(a => a.title === 'E2E快剪片段' && a.status === 'ready') || false
      }, 'Quick Trim child asset did not appear')

      await verifyPlayableWithFfmpeg(clipAsset.file_path)

      const spoofRes = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: 5000,
            path: '/api/recorder/status',
            headers: { Host: '192.168.1.99:5000' },
          },
          res => resolve(res.statusCode),
        )
        req.on('error', reject)
        req.end()
      })
      assert.equal(spoofRes, 403)
    },
  )

  await step(
    'closed-loop asset library: add/refresh directory, create subfolder, move, rename, responsive, safe remove',
    async () => {
      await page
        .locator('[data-slot="sheet-content"]')
        .getByRole('button', { name: 'Close' })
        .click()
      await page.locator('[data-slot="sheet-overlay"]').waitFor({ state: 'detached' })

      const externalVault = path.join(scratch, 'external-vault')
      const externalClip = path.join(externalVault, 'outer_clip.mp4')
      await buildMp4File(externalClip, 2)

      const addDirRes = await page.evaluate(
        dirPath =>
          window.ipcRenderer.invoke('tasks:recorder:addDirectory', {
            path: dirPath,
            name: '外置E2E目录',
            auto_scan: true,
          }),
        externalVault,
      )
      assert.equal(addDirRes.ok, true)
      const extDirId = addDirRes.directory.id
      await page.getByTestId(`directory-item-${extDirId}`).click()

      const externalAsset = await eventually(async () => {
        const res = await fetch(
          `http://127.0.0.1:5000/api/recorder/assets?directory_id=${encodeURIComponent(extDirId)}`,
        )
        const body = await res.json()
        return body.assets.find(a => a.file_name === 'outer_clip.mp4') || false
      }, 'external directory asset did not index cleanly')

      await page.getByTestId(`asset-card-${externalAsset.id}`).waitFor({ state: 'visible' })

      // Create subfolder via UI dialog
      await page.getByTestId('asset-new-folder-btn').click()
      await page.getByTestId('asset-text-dialog-input').fill('归档切片')
      await page.getByTestId('asset-text-dialog-confirm').click()
      await page.getByTestId('subfolder-item-归档切片').waitFor({ state: 'visible' })

      // Move asset into subfolder via card action popover -> MoveAssetsDialog
      await page.getByTestId(`asset-card-menu-${externalAsset.id}`).click()
      await page.getByRole('button', { name: '移动到目录...' }).click()
      await page.getByTestId('move-target-归档切片').click()
      await page.getByTestId('move-assets-confirm-btn').click()

      await page.getByTestId('subfolder-item-归档切片').click()
      await eventually(async () => {
        const res = await fetch(
          `http://127.0.0.1:5000/api/recorder/assets?directory_id=${encodeURIComponent(extDirId)}`,
        )
        const body = await res.json()
        const moved = body.assets.find(a => a.id === externalAsset.id)
        return moved?.relative_dir === '归档切片' ? moved : false
      }, 'asset move into subfolder did not persist')

      // Rename asset disk file via UI
      await page.getByTestId(`asset-card-menu-${externalAsset.id}`).click()
      await page.getByRole('button', { name: '重命名文件' }).click()
      await page.getByTestId('asset-text-dialog-input').fill('精选开场')
      await page.getByTestId('asset-text-dialog-confirm').click()

      await eventually(async () => {
        const res = await fetch(
          `http://127.0.0.1:5000/api/recorder/assets?directory_id=${encodeURIComponent(extDirId)}`,
        )
        const body = await res.json()
        return body.assets.some(a => a.id === externalAsset.id && a.file_name === '精选开场.mp4')
      }, 'asset disk rename did not complete')

      // Drop a new MP4 on disk and verify Refresh discovers it idempotently
      const droppedFile = path.join(externalVault, '归档切片', 'disk_drop.mp4')
      await buildMp4File(droppedFile, 1)
      await page.getByTestId('asset-refresh-btn').click()
      await eventually(async () => {
        const res = await fetch(
          `http://127.0.0.1:5000/api/recorder/assets?directory_id=${encodeURIComponent(extDirId)}`,
        )
        const body = await res.json()
        return body.assets.some(a => a.file_name === 'disk_drop.mp4')
      }, 'disk drop asset not discovered on refresh')

      // Responsive & dark mode asset library checks
      await page.getByTestId('rail-view-all').click()
      await page.waitForTimeout(200)
      for (const [w, h] of [
        [1280, 800],
        [1024, 768],
      ]) {
        await setContentSize(w, h)
        await assertNoHorizontalOverflow()
        await page.screenshot({ path: path.join(reportDir, `recorder-assets-${w}x${h}.png`) })
      }
      await setContentSize(1280, 800)
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      await page.waitForTimeout(150)
      await assertNoHorizontalOverflow()
      await page.screenshot({ path: path.join(reportDir, 'recorder-assets-dark-1280.png') })
      await page.evaluate(() => document.documentElement.classList.remove('dark'))
      await page.waitForTimeout(100)

      // Delete subfolder safely, then copy another file in externalVault root and remove directory index (keeping disk file)
      const keepOnDisk = path.join(externalVault, 'keep_after_remove.mp4')
      await buildMp4File(keepOnDisk, 1)
      await page.getByRole('button', { name: '操作文件夹 归档切片' }).click({ force: true })
      await page.getByRole('button', { name: '移至回收站' }).click()
      await page.getByRole('button', { name: '确认移至回收站' }).click()
      await page.getByTestId('subfolder-item-归档切片').waitFor({ state: 'detached' })

      await page.getByRole('button', { name: '操作 外置E2E目录' }).click({ force: true })
      await page.getByRole('button', { name: '移出素材库（不删文件）' }).click()
      await page.getByRole('button', { name: '确认移出' }).click()
      await page.getByTestId(`directory-item-${extDirId}`).waitFor({ state: 'detached' })

      const keepStat = await fs.stat(keepOnDisk)
      assert.ok(keepStat.isFile(), 'Removing directory from library must keep original disk files')
    },
  )

  await step(
    'changing the default folder keeps older recordings in both library totals',
    async () => {
      const { settings, asset_count: total } = await (
        await fetch('http://127.0.0.1:5000/api/recorder/status')
      ).json()
      assert.ok(total > 0)
      const newRoot = path.join(scratch, 'new-recordings')
      await fs.mkdir(newRoot)
      const changeRoot = dir =>
        page.evaluate(
          save_dir => window.ipcRenderer.invoke('tasks:recorder:updateSettings', { save_dir }),
          dir,
        )
      try {
        await changeRoot(newRoot)
        const directory = page.getByTestId('directory-item-default')
        await eventually(
          async () => (await directory.textContent()).trim().endsWith('0'),
          'The new default folder should be empty',
        )
        for (const name of ['recorder-tab-assets', 'rail-view-all']) {
          assert.equal(
            Number((await page.getByTestId(name).textContent()).match(/\d+$/)?.[0]),
            total,
          )
        }
      } finally {
        await changeRoot(settings.save_dir)
      }
    },
  )

  await step(
    'recorder filter, tab, view mode, and route state persist across switches and reload',
    async () => {
      await page.getByTestId('recorder-tab-monitor').click()
      const monitoringBtn = page.getByTestId('monitor-filter-monitoring')
      await monitoringBtn.click()
      assert.equal(await monitoringBtn.getAttribute('aria-pressed'), 'true')

      // Switch to Assets tab and toggle Table view + verify date column header sort
      await setContentSize(1280, 800)
      await page.getByTestId('recorder-tab-assets').click()
      await page.getByRole('button', { name: '列表视图' }).click()
      const table = page.getByTestId('asset-table')
      await table.waitFor({ state: 'visible' })
      for (const width of [1024, 1280]) {
        await setContentSize(width, 800)
        await assertNoHorizontalOverflow()
        const fits = await table.evaluate(el => {
          const bounds = el.getBoundingClientRect()
          const actions = el.querySelectorAll('[data-asset-focus-id] button[aria-label^="操作 "]')
          return (
            actions.length > 0 &&
            Array.from(actions).every(button => {
              const rect = button.getBoundingClientRect()
              return rect.width > 0 && rect.left >= bounds.left && rect.right <= bounds.right
            })
          )
        })
        assert.ok(fits, `Asset row actions clipped at ${width}px`)
      }
      await page.screenshot({ path: path.join(reportDir, 'recorder-assets-table-1280.png') })
      const rows = table.locator('[data-asset-focus-id]')
      await rows.first().getByRole('checkbox').focus()
      await page.keyboard.press('ArrowDown')
      assert.ok(await rows.nth(1).evaluate(row => row.contains(document.activeElement)))
      await page.keyboard.press('Space')
      await page.getByTestId('trim-start-input').waitFor()
      await page.keyboard.press('Escape')
      await page.locator('[data-slot="sheet-overlay"]').waitFor({ state: 'detached' })
      await rows.first().getByRole('checkbox').focus()
      await page.getByTestId('recorder-settings-btn').click()
      await page.locator('[data-slot="sheet-content"] [role="tab"]').first().focus()
      await page.keyboard.press('s')
      await page.keyboard.press('Escape')
      await page.locator('[data-slot="sheet-overlay"]').waitFor({ state: 'detached' })
      const response = await fetch('http://127.0.0.1:5000/api/recorder/assets')
      assert.ok((await response.json()).assets.every(asset => !asset.starred))
      const createdSortBtn = page.getByTestId('asset-sort-col-created')
      await createdSortBtn.waitFor({ state: 'visible' })
      await createdSortBtn.click()
      await eventually(
        async () => (await createdSortBtn.getAttribute('data-sort')) === 'ascending',
        'table created column did not switch to ascending sort',
      )
      await createdSortBtn.click()
      await eventually(
        async () => (await createdSortBtn.getAttribute('data-sort')) === 'descending',
        'table created column did not toggle back to descending sort',
      )

      // Switch back to Monitor tab -> monitoring filter stays selected
      await page.getByTestId('recorder-tab-monitor').click()
      assert.equal(
        await page.getByTestId('monitor-filter-monitoring').getAttribute('aria-pressed'),
        'true',
      )

      // Navigate away to Relay and back to Recorder -> Assets tab & Table view stay active
      await page.getByTestId('recorder-tab-assets').click()
      await page.getByRole('link', { name: '转播' }).click()
      await page.getByRole('heading', { name: '转播', exact: true }).waitFor({ state: 'visible' })
      await page.getByRole('link', { name: '录制' }).click()
      await page.getByTestId('asset-table').waitFor({ state: 'visible' })

      // Full window reload -> Assets tab, Table view, and Monitoring filter all persist
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page
        .getByRole('heading', { name: '直播录制', exact: true })
        .waitFor({ state: 'visible' })
      await page.getByTestId('asset-table').waitFor({ state: 'visible' })

      await page.getByRole('button', { name: '网格视图' }).click()
      await page.getByTestId('recorder-tab-monitor').click()
      assert.equal(
        await page.getByTestId('monitor-filter-monitoring').getAttribute('aria-pressed'),
        'true',
      )
      await page.getByTestId('monitor-filter-all').click()
      assert.equal(
        await page.getByTestId('monitor-filter-all').getAttribute('aria-pressed'),
        'true',
      )
    },
  )

  await step(
    'room notes survive reload, copy in full and clear only after confirmation',
    async () => {
      const button = page.locator('[data-testid^="room-note-btn-"]').first()
      await button.hover()
      await page.getByRole('tooltip').filter({ hasText: '卤肥肠' }).waitFor()
      await button.click()
      const editor = page.getByTestId('room-note-input')
      const note = await editor.inputValue()
      assert.match(note, /卤肥肠：69.9\/6斤\n佣金7.5-8\/单/)
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async text => {
              window.copiedNote = text
            },
          },
        })
      })
      try {
        await page.getByTestId('room-note-copy').click()
        assert.equal(await page.evaluate(() => window.copiedNote), note)
      } finally {
        await page.evaluate(() => {
          delete navigator.clipboard
          delete window.copiedNote
        })
      }
      await page.getByTestId('room-note-clear').click()
      await page.getByTestId('room-note-clear-dialog').getByRole('button', { name: '取消' }).click()
      assert.equal(await editor.inputValue(), note)
      await editor.fill('')
      await page.getByTestId('room-note-save').click()
      await page.getByTestId('room-note-confirm-clear').click()
      await page.getByTestId('room-note-sheet').waitFor({ state: 'detached' })
      assert.match(await button.innerText(), /添加备注/)
      const snap = await (await fetch('http://127.0.0.1:5000/api/recorder/status')).json()
      assert.equal(snap.tasks[0].room_note, '')
    },
  )

  await step(
    'PushPlus config masks secret token, sends test push, and notifies for notify-only room without recording',
    async () => {
      await setContentSize(1280, 800)
      await page.getByTestId('recorder-settings-btn').click()
      await page.getByTestId('recorder-settings-tab-notify').click()

      const tokenInput = page.getByTestId('pushplus-token-input')
      await tokenInput.waitFor({ state: 'visible', timeout: 15000 })
      assert.equal(
        await page.getByTestId('pushplus-channel-wechat').getAttribute('aria-pressed'),
        'true',
      )
      assert.equal(await page.getByTestId('pushplus-option-webhook').count(), 0)

      await page.getByTestId('pushplus-channel-webhook').click()
      const webhookOpt = page.getByTestId('pushplus-option-webhook')
      await webhookOpt.waitFor({ state: 'visible' })
      await webhookOpt.fill('e2e_bot')

      const quietToggle = page.getByRole('switch', { name: '启用免打扰时段' })
      await quietToggle.click()
      await page.getByTestId('pushplus-quiet-start-minute-select').click()
      await page.getByRole('option', { name: '15 分', exact: true }).click()
      await page.getByTestId('pushplus-quiet-end-minute-select').click()
      await page.getByRole('option', { name: '47 分', exact: true }).click()
      // Keep the notification fixture independent of the machine's local time.
      await quietToggle.click()
      await tokenInput.fill('E2E_SECRET_PUSHPLUS_TOKEN_9999')
      await page.getByTestId('pushplus-save-btn').click()

      const cfgRes = await eventually(async () => {
        const res = await fetch('http://127.0.0.1:5000/api/recorder/notify/config')
        const txt = await res.text()
        const json = JSON.parse(txt)
        if (json.config?.token_configured && json.config?.channels?.includes('webhook')) {
          assert.equal(
            txt.includes('E2E_SECRET_PUSHPLUS_TOKEN_9999'),
            false,
            'GET notify/config must never expose plaintext token',
          )
          assert.equal(
            txt.includes('e2e_bot'),
            false,
            'GET notify/config must never expose plaintext channel_options secret',
          )
          return json
        }
        return false
      }, 'PushPlus token save did not persist masked multi-channel config')
      assert.equal(cfgRes.config.token_preview, 'E2E_****9999')
      assert.equal(cfgRes.config.quiet_start, '23:15')
      assert.equal(cfgRes.config.quiet_end, '08:47')
      assert.equal(cfgRes.config.quiet_hours_enabled, false)
      assert.deepEqual(cfgRes.config.channels, ['wechat', 'webhook'])
      assert.equal(Object.keys(cfgRes.config.channel_options || {}).length, 0)
      assert.equal(cfgRes.config.channel_options_configured?.webhook, true)
      assert.ok(cfgRes.config.channel_options_preview?.webhook)

      await page.getByTestId('pushplus-test-btn').click()
      await page.getByTestId('pushplus-test-feedback').waitFor({ state: 'visible' })
      await eventually(
        async () =>
          mockPushPlusSent.some(
            item =>
              item.path === '/batchSend' &&
              item.channel === 'wechat,webhook' &&
              item.option === ',e2e_bot' &&
              String(item.title || '').includes('[测试]'),
          ),
        'Mock PushPlus /batchSend endpoint did not receive multi-channel test push',
      )
      await assertNoHorizontalOverflow()
      await page.screenshot({ path: path.join(reportDir, 'recorder-notify-settings-1280.png') })

      await page
        .locator('[data-slot="sheet-content"]')
        .getByRole('button', { name: 'Close' })
        .click()
      await page.locator('[data-slot="sheet-overlay"]').waitFor({ state: 'detached' })

      const initialSnap = await (await fetch('http://127.0.0.1:5000/api/recorder/status')).json()
      const mainTaskId = initialSnap.tasks[0]?.id
      assert.ok(mainTaskId, 'Expected primary fixture room task')
      const mainModeSelect = page.getByTestId(`room-mode-select-${mainTaskId}`)
      await mainModeSelect.waitFor({ state: 'visible' })
      assert.match((await mainModeSelect.textContent()) ?? '', /已暂停/)

      const notifyOnlyUrl = `${fixtureUrl}?notify=1`
      const addedNotifyRes = await page.evaluate(
        url =>
          window.ipcRenderer.invoke('tasks:recorder:addTasks', [
            { room_url: url, monitor_enabled: false, notify_enabled: true },
          ]),
        notifyOnlyUrl,
      )
      assert.equal(addedNotifyRes.added, 1)
      const notifyTaskId = addedNotifyRes.data.tasks.find(t => t.room_url === notifyOnlyUrl)?.id
      assert.ok(notifyTaskId, 'Notify-only room was not added')

      const notifyModeSelect = page.getByTestId(`room-mode-select-${notifyTaskId}`)
      await notifyModeSelect.waitFor({ state: 'visible' })
      assert.match((await notifyModeSelect.textContent()) ?? '', /仅通知/)
      await page.getByTestId('recorder-auto-monitor-badge').waitFor({ state: 'visible' })

      await eventually(
        async () =>
          mockPushPlusSent.some(
            item =>
              item.path === '/batchSend' &&
              !String(item.title || '').includes('[测试]') &&
              String(item.title || '').includes('开播'),
          ),
        'Notify-only room did not auto-monitor and emit live_start PushPlus message',
      )

      const duringMonitorSnap = await (
        await fetch('http://127.0.0.1:5000/api/recorder/status')
      ).json()
      assert.equal(
        duringMonitorSnap.active_recordings,
        0,
        'Notify-only room must NOT start FFmpeg recording',
      )

      // Switch notify-only room to paused via single 4-way mode selector
      await notifyModeSelect.click()
      await page.getByRole('option', { name: /已暂停/ }).click()
      await eventually(async () => {
        const snap = await (await fetch('http://127.0.0.1:5000/api/recorder/status')).json()
        return snap.monitor_running === false
      }, 'Auto monitor should stop when all rooms are paused')

      await page
        .getByTestId(`recorder-room-${notifyTaskId}`)
        .getByRole('button', { name: /^删除 / })
        .click()
      await page.getByRole('alertdialog').waitFor()
      await page.evaluate(
        nId => window.ipcRenderer.invoke('tasks:recorder:deleteTask', nId),
        notifyTaskId,
      )
      await page.getByRole('alertdialog').waitFor({ state: 'detached' })
    },
  )

  await step(
    'switching actively recording room mode to paused stops capture immediately',
    async () => {
      const initialSnap = await (await fetch('http://127.0.0.1:5000/api/recorder/status')).json()
      const mainTaskId = initialSnap.tasks[0]?.id
      assert.ok(mainTaskId, 'Expected primary fixture room task')
      const beforeAssets = await (await fetch('http://127.0.0.1:5000/api/recorder/assets')).json()
      const beforeAssetIds = new Set(beforeAssets.assets.map(a => a.id))

      const modeSelect = page.getByTestId(`room-mode-select-${mainTaskId}`)
      await modeSelect.click()
      await page.getByRole('option', { name: /^自动录制/ }).click()

      await eventually(async () => {
        const snap = await (await fetch('http://127.0.0.1:5000/api/recorder/status')).json()
        return (
          snap.active_recordings === 1 &&
          snap.tasks[0]?.state === 'recording' &&
          snap.tasks[0]?.bytes_written > 1024
        )
      }, 'Expected primary room to begin recording after switching to auto record')

      await modeSelect.click()
      await page.getByRole('option', { name: /^已暂停/ }).click()

      await eventually(async () => {
        const snap = await (await fetch('http://127.0.0.1:5000/api/recorder/status')).json()
        return (
          snap.active_recordings === 0 &&
          snap.tasks[0]?.state === 'idle' &&
          snap.tasks[0]?.monitor_enabled === false
        )
      }, 'Switching actively recording room mode to paused did not stop capture immediately')

      const settledAsset = await eventually(async () => {
        const assetsBody = await (await fetch('http://127.0.0.1:5000/api/recorder/assets')).json()
        if (assetsBody.assets.some(a => a.status === 'processing' || a.status === 'writing')) {
          return false
        }
        return (
          assetsBody.assets.find(
            a => !beforeAssetIds.has(a.id) && a.status === 'ready' && a.container === 'mp4',
          ) || false
        )
      }, 'Post-pause MP4 remux did not produce a ready asset')
      await verifyPlayableWithFfmpeg(settledAsset.file_path)
    },
  )

  await step(
    'app quit while recording gracefully finalizes file and exits all sidecars',
    async () => {
      const startBtn = page.getByRole('button', { name: '立即录制' }).first()
      await startBtn.click()

      await eventually(async () => {
        const res = await fetch('http://127.0.0.1:5000/api/recorder/status')
        const snap = await res.json()
        return snap.tasks[0]?.state === 'recording' && snap.tasks[0]?.bytes_written > 1024
      }, 'second recording failed to capture bytes before quit')

      const closed = application.waitForEvent('close', { timeout: 30000 })
      await application.evaluate(({ app }) => app.quit())
      await closed
      application = undefined
      page = undefined

      await eventually(
        async () => (await backendProcesses()).length === 0,
        'stray video-box.exe survived app quit',
      )

      const recordingsDir = path.join(profileDir, 'video-relay', 'recordings')
      const files = await fs.readdir(recordingsDir)
      const tsFiles = files.filter(f => f.endsWith('.ts'))
      assert.ok(
        tsFiles.length >= 1,
        `Expected finalized TS file after clean quit, got ${JSON.stringify(files)}`,
      )
      const latestTs = path.join(recordingsDir, tsFiles.sort().at(-1))
      await verifyPlayableWithFfmpeg(latestTs)
    },
  )
} catch (error) {
  process.exitCode = 1
  log(`FAIL ${error.stack}`)
} finally {
  for (const res of fixtureResponses) {
    res.destroy()
  }
  if (application) {
    await application.close().catch(() => {})
  }
  if (fixtureServer) {
    fixtureServer.close()
  }
  if (mockPushPlusServer) {
    mockPushPlusServer.close()
  }
  const finalReport = path.join(reportDir, 'report.json')
  await fs.writeFile(
    finalReport,
    JSON.stringify(
      {
        startedAt,
        results,
        passed: process.exitCode !== 1,
      },
      null,
      2,
    ),
  )
  log(`Report: ${finalReport}`)
}
