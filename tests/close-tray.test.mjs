import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  applyRecordingBadgeToBgra,
  DEFAULT_APP_PREFERENCES,
  decideWindowClose,
  EMPTY_BACKGROUND_ACTIVITY,
  formatBusyQuitDialog,
  formatTransferSpeed,
  formatTrayHintNotification,
  formatTrayStatusLabel,
  formatTrayTooltip,
  hasBlockingBackgroundWork,
  isCloseWindowBehavior,
  loadAppPreferences,
  normalizeAppPreferences,
  saveAppPreferences,
} from '../electron/main/managers/closeTrayModel.ts'

function createTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oba-close-tray-'))
  return {
    dir,
    prefsPath: path.join(dir, 'nested', 'app-preferences.json'),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('normalizeAppPreferences handles valid, partial, invalid, and non-object inputs', () => {
  assert.deepEqual(normalizeAppPreferences(null), DEFAULT_APP_PREFERENCES)
  assert.deepEqual(normalizeAppPreferences(undefined), DEFAULT_APP_PREFERENCES)
  assert.deepEqual(normalizeAppPreferences([]), DEFAULT_APP_PREFERENCES)
  assert.deepEqual(normalizeAppPreferences('quit'), DEFAULT_APP_PREFERENCES)
  assert.deepEqual(normalizeAppPreferences({ closeBehavior: 'invalid', trayHintShown: 'yes' }), {
    closeBehavior: 'minimize-to-tray',
    trayHintShown: false,
  })
  assert.deepEqual(normalizeAppPreferences({ closeBehavior: 'quit', trayHintShown: true }), {
    closeBehavior: 'quit',
    trayHintShown: true,
  })
  assert.deepEqual(normalizeAppPreferences({ closeBehavior: 'quit' }), {
    closeBehavior: 'quit',
    trayHintShown: false,
  })
  assert.equal(isCloseWindowBehavior('minimize-to-tray'), true)
  assert.equal(isCloseWindowBehavior('quit'), true)
  assert.equal(isCloseWindowBehavior('hide'), false)
})

test('loadAppPreferences and saveAppPreferences persist atomically and tolerate corrupt files', () => {
  const tmp = createTempDir()
  try {
    assert.deepEqual(loadAppPreferences(tmp.prefsPath), DEFAULT_APP_PREFERENCES)

    saveAppPreferences(tmp.prefsPath, { closeBehavior: 'quit', trayHintShown: true })
    assert.equal(fs.existsSync(tmp.prefsPath), true)
    assert.equal(fs.existsSync(`${tmp.prefsPath}.tmp`), false)
    assert.deepEqual(loadAppPreferences(tmp.prefsPath), {
      closeBehavior: 'quit',
      trayHintShown: true,
    })

    fs.writeFileSync(tmp.prefsPath, '{corrupt json', 'utf8')
    assert.deepEqual(loadAppPreferences(tmp.prefsPath), DEFAULT_APP_PREFERENCES)

    fs.writeFileSync(tmp.prefsPath, JSON.stringify({ closeBehavior: 'bogus', trayHintShown: 1 }))
    assert.deepEqual(loadAppPreferences(tmp.prefsPath), DEFAULT_APP_PREFERENCES)
  } finally {
    tmp.cleanup()
  }
})

test('decideWindowClose covers every LifecyclePhase x CloseWindowBehavior x trayHintShown combination', () => {
  const phases = ['running', 'confirming-quit', 'cleaning-up', 'ready-to-exit']
  const behaviors = ['minimize-to-tray', 'quit']
  const hints = [false, true]

  for (const phase of phases) {
    for (const closeBehavior of behaviors) {
      for (const trayHintShown of hints) {
        const decision = decideWindowClose(phase, { closeBehavior, trayHintShown })
        if (phase === 'cleaning-up' || phase === 'ready-to-exit') {
          assert.deepEqual(decision, { action: 'allow-close' })
        } else if (phase === 'confirming-quit') {
          assert.deepEqual(decision, { action: 'ignore' })
        } else if (closeBehavior === 'minimize-to-tray') {
          assert.deepEqual(decision, { action: 'hide-to-tray', showHint: !trayHintShown })
        } else {
          assert.deepEqual(decision, { action: 'check-quit' })
        }
      }
    }
  }
})

test('hasBlockingBackgroundWork distinguishes data-risk tasks from passive monitoring and relay', () => {
  assert.equal(hasBlockingBackgroundWork(EMPTY_BACKGROUND_ACTIVITY), false)
  assert.equal(
    hasBlockingBackgroundWork({
      ...EMPTY_BACKGROUND_ACTIVITY,
      monitorRunning: true,
      relayStreaming: true,
    }),
    false,
  )
  assert.equal(
    hasBlockingBackgroundWork({ ...EMPTY_BACKGROUND_ACTIVITY, activeRecordings: 1 }),
    true,
  )
  assert.equal(
    hasBlockingBackgroundWork({ ...EMPTY_BACKGROUND_ACTIVITY, activePostProcesses: 1 }),
    true,
  )
  assert.equal(
    hasBlockingBackgroundWork({ ...EMPTY_BACKGROUND_ACTIVITY, activeLanTransfers: 2 }),
    true,
  )
})

test('formatTrayStatusLabel and formatTrayTooltip summarize live background activities cleanly', () => {
  assert.equal(formatTransferSpeed(0), '0 KB/s')
  assert.equal(formatTransferSpeed(640 * 1024), '640 KB/s')
  assert.equal(formatTransferSpeed(2.4 * 1024 * 1024), '2.4 MB/s')

  assert.equal(formatTrayStatusLabel(EMPTY_BACKGROUND_ACTIVITY), '后台运行中 · 空闲')
  assert.equal(formatTrayTooltip(EMPTY_BACKGROUND_ACTIVITY), 'OBA 直播工具')

  const recording = {
    ...EMPTY_BACKGROUND_ACTIVITY,
    activeRecordings: 2,
    recordingBytesPerSec: Math.round(2.4 * 1024 * 1024),
    monitorRunning: true,
  }
  assert.equal(formatTrayStatusLabel(recording), '录制中 · 2 路直播 · 2.4 MB/s')
  assert.equal(formatTrayTooltip(recording), 'OBA 直播工具 · 正在录制 2 路直播 · 2.4 MB/s')

  const recordingSlow = {
    ...EMPTY_BACKGROUND_ACTIVITY,
    activeRecordings: 1,
    recordingBytesPerSec: 512 * 1024,
  }
  assert.equal(formatTrayStatusLabel(recordingSlow), '录制中 · 1 路直播 · 512 KB/s')
  assert.equal(formatTrayTooltip(recordingSlow), 'OBA 直播工具 · 正在录制 1 路直播 · 512 KB/s')

  const remuxing = { ...EMPTY_BACKGROUND_ACTIVITY, activePostProcesses: 1 }
  assert.equal(formatTrayStatusLabel(remuxing), '转封装中 · 1 个素材')
  assert.equal(formatTrayTooltip(remuxing), 'OBA 直播工具 · 正在转封装 1 个素材')

  const lan = { ...EMPTY_BACKGROUND_ACTIVITY, activeLanTransfers: 1 }
  assert.equal(formatTrayStatusLabel(lan), '局域网传输中 · 1 项')
  assert.equal(formatTrayTooltip(lan), 'OBA 直播工具 · 正在局域网传输 1 项')

  const combinedBlocking = {
    ...EMPTY_BACKGROUND_ACTIVITY,
    activeRecordings: 2,
    recordingBytesPerSec: 1536 * 1024,
    activeLanTransfers: 1,
  }
  assert.equal(formatTrayStatusLabel(combinedBlocking), '录制 2 路 (1.5 MB/s) · 传输 1 项')
  assert.equal(formatTrayTooltip(combinedBlocking), 'OBA 直播工具 · 正在录制 2 路直播 · 1.5 MB/s')

  const monitoring = { ...EMPTY_BACKGROUND_ACTIVITY, monitorRunning: true }
  assert.equal(formatTrayStatusLabel(monitoring), '后台监控开播中')
  assert.equal(formatTrayTooltip(monitoring), 'OBA 直播工具 · 后台监控开播中')

  const relaying = { ...EMPTY_BACKGROUND_ACTIVITY, relayStreaming: true }
  assert.equal(formatTrayStatusLabel(relaying), '直播转播中')
  assert.equal(formatTrayTooltip(relaying), 'OBA 直播工具 · 直播转播中')

  const monitorAndRelay = {
    ...EMPTY_BACKGROUND_ACTIVITY,
    monitorRunning: true,
    relayStreaming: true,
  }
  assert.equal(formatTrayStatusLabel(monitorAndRelay), '后台监控 · 直播转播中')
})

test('formatTrayHintNotification describes idle and active background states clearly', () => {
  const idleHint = formatTrayHintNotification(EMPTY_BACKGROUND_ACTIVITY)
  assert.match(idleHint.title, /系统托盘/)
  assert.match(idleHint.body, /点击托盘图标/)
  assert.match(idleHint.body, /右键托盘图标/)

  const busyHint = formatTrayHintNotification({
    ...EMPTY_BACKGROUND_ACTIVITY,
    activeRecordings: 2,
    activeLanTransfers: 1,
  })
  assert.match(busyHint.body, /正在录制 2 路直播/)
  assert.match(busyHint.body, /正在局域网传输 1 项/)
})

test('formatBusyQuitDialog lists active blocking items and defaults safely to minimize-to-tray', () => {
  const dialog = formatBusyQuitDialog({
    activeRecordings: 2,
    recordingBytesPerSec: 1024 * 1024,
    activePostProcesses: 1,
    monitorRunning: true,
    activeLanTransfers: 3,
    relayStreaming: true,
  })
  assert.deepEqual(dialog.buttons, ['最小化到托盘', '安全停止并退出'])
  assert.equal(dialog.defaultId, 0)
  assert.equal(dialog.cancelId, 0)
  assert.match(dialog.detail, /正在录制 2 路直播/)
  assert.match(dialog.detail, /正在转封装 1 个素材/)
  assert.match(dialog.detail, /正在进行 3 项局域网传输/)
})

test('applyRecordingBadgeToBgra paints an emerald bottom-right dot without mutating input', () => {
  const width = 32
  const height = 32
  const original = Buffer.alloc(width * height * 4, 0)
  for (let i = 0; i < original.length; i += 4) {
    original[i] = 20
    original[i + 1] = 40
    original[i + 2] = 60
    original[i + 3] = 255
  }
  const snapshot = Buffer.from(original)

  const badged = applyRecordingBadgeToBgra(original, width, height)

  assert.notEqual(badged, original)
  assert.equal(Buffer.compare(original, snapshot), 0)
  assert.deepEqual([...badged.subarray(0, 4)], [20, 40, 60, 255])

  let emeraldPixels = 0
  let darkRingPixels = 0
  for (let y = 16; y < height; y++) {
    for (let x = 16; x < width; x++) {
      const o = (y * width + x) * 4
      const [b, g, r, a] = [badged[o], badged[o + 1], badged[o + 2], badged[o + 3]]
      if (b === 0x81 && g === 0xb9 && r === 0x10 && a === 0xff) emeraldPixels++
      if (b === 0x2a && g === 0x17 && r === 0x0f && a === 0xff) darkRingPixels++
    }
  }
  assert.ok(emeraldPixels >= 20, `expected crisp emerald badge pixels, got ${emeraldPixels}`)
  assert.ok(darkRingPixels >= 10, `expected dark ring pixels, got ${darkRingPixels}`)
})
