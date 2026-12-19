import assert from 'node:assert/strict'
import test from 'node:test'
import { unixRuntimeTarget } from '../scripts/build-video-box.mjs'

test('unix runtime archives use platform-native FFmpeg, ffprobe, and Node names', () => {
  const linux = unixRuntimeTarget('linux', 'x64')
  assert.equal(linux.sidecarName, 'video-box')
  assert.equal(linux.ffmpegName, 'ffmpeg')
  assert.equal(linux.ffprobeName, 'ffprobe')
  assert.equal(linux.nodeName, 'node')
  assert.match(linux.node.file, /linux-x64/)
  assert.match(linux.ffmpeg.files[0].file, /linux64/)

  const linuxArm = unixRuntimeTarget('linux', 'arm64')
  assert.match(linuxArm.node.file, /linux-arm64/)
  assert.match(linuxArm.ffmpeg.files[0].file, /linuxarm64/)

  const macIntel = unixRuntimeTarget('darwin', 'x64')
  assert.equal(macIntel.sidecarName, 'video-box')
  assert.equal(macIntel.ffmpeg.files[0].binary, 'ffmpeg')
  assert.equal(macIntel.ffmpeg.files[1].binary, 'ffprobe')
  assert.match(macIntel.node.file, /darwin-x64/)

  const macArm = unixRuntimeTarget('darwin', 'arm64')
  assert.match(macArm.node.file, /darwin-arm64/)
  assert.match(macArm.ffmpeg.files[0].url, /macos\/arm64/)
})

test('unix runtime builder rejects Windows and unknown architectures', () => {
  assert.throws(() => unixRuntimeTarget('win32', 'x64'), /darwin and linux/)
  assert.throws(() => unixRuntimeTarget('linux', 'ia32'), /architecture/)
})
